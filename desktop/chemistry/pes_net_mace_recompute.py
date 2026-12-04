"""Low-memory force evaluation for the pinned float32 MACE networks."""

from contextlib import contextmanager
from functools import partial

from pes_net_accelerator_orb import replace_attributes


_PRODUCT_ROWS = 128
_EDGE_ROWS = 4096


class MaceRecompute:
    """Build task-owned forward wrappers for the broker's exclusive lane."""

    @classmethod
    def create(cls, torch, network):
        from e3nn.o3 import TensorProduct
        from mace.modules.blocks import EquivariantProductBasisBlock, RealAgnosticResidualNonLinearInteractionBlock
        from mace.modules.models import ScaleShiftMACE

        if type(network) is not ScaleShiftMACE:
            from mace.modules.extensions import PolarMACE

            if type(network) is not PolarMACE:
                return None
        parameter = next(network.parameters(), None)
        if parameter is None or parameter.dtype != torch.float32:
            return None
        if (len(network.interactions) != 2 or len(network.products) != 2
                or any(type(layer) is not RealAgnosticResidualNonLinearInteractionBlock
                       or type(layer.conv_tp) is not TensorProduct
                       or hasattr(layer, 'conv_fusion') for layer in network.interactions)
                or any(type(layer) is not EquivariantProductBasisBlock for layer in network.products)):
            return None
        return cls(torch, network)

    def __init__(self, torch, network):
        from torch.utils.checkpoint import checkpoint

        self._interactions = tuple(network.interactions)
        self._replacements = (
            *((layer, 'forward', partial(checkpoint, layer.forward, use_reentrant=False))
              for layer in self._interactions),
            *((layer.conv_tp, 'forward', _chunked_edges(checkpoint, layer.conv_tp.forward))
              for layer in self._interactions),
            *((layer, 'forward', _chunked_product(torch, checkpoint, layer.forward))
              for layer in network.products),
        )

    @contextmanager
    def applied(self):
        from torch.utils.checkpoint import set_checkpoint_early_stop

        # The packaged e3nn TorchScript graphs would wrap the early-stop
        # exception in RuntimeError. Recompute the complete scoped block.
        enabled = []
        try:
            for layer in self._interactions:
                # This native dispatch expects the tensor product to return
                # one receiver sum per node. All density and normalization
                # terms still use the complete original graph in the caller.
                layer.conv_fusion = True
                enabled.append(layer)
            with set_checkpoint_early_stop(False), replace_attributes(self._replacements):
                yield
        finally:
            for layer in reversed(enabled):
                del layer.conv_fusion


def _chunked_product(torch, checkpoint, original):
    def forward(node_feats, sc, node_attrs):
        count = len(node_feats)
        if len(node_attrs) != count or (sc is not None and len(sc) != count):
            return original(node_feats, sc, node_attrs)
        if count <= _PRODUCT_ROWS:
            return checkpoint(original, node_feats, sc, node_attrs, use_reentrant=False)
        # This layer couples feature channels within each node. Slice along
        # nodes and restore atom order before any subsequent interaction.
        outputs = []
        for start in range(0, count, _PRODUCT_ROWS):
            rows = slice(start, start + _PRODUCT_ROWS)
            outputs.append(checkpoint(original, node_feats[rows], sc[rows] if sc is not None else None,
                                      node_attrs[rows], use_reentrant=False))
        return torch.cat(outputs, dim=0)

    return forward


def _chunked_edges(checkpoint, original):
    def values_at(source, attributes, weights, senders):
        return original(source.index_select(0, senders), attributes, weights)

    def forward(source, attributes, weights, edge_index):
        message = None
        for start in range(0, max(1, len(attributes)), _EDGE_ROWS):
            part = slice(start, start + _EDGE_ROWS)
            values = checkpoint(values_at, source, attributes[part], weights[part], edge_index[0, part],
                                use_reentrant=False)
            if message is None:
                message = values.new_zeros((len(source), values.shape[-1]))
            receivers = edge_index[1, part, None].expand_as(values)
            message.scatter_add_(0, receivers, values)
        return message

    return forward
