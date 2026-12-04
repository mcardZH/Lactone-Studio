"""FP32 Warp gather/scatter kernels and closed-form Wigner rotations for AnySolv Compact.

The fused operations follow the checked 2026-12-02 Split-M prototype. Autograd
inputs carry the already-bound Warp stream, including when Torch captures them.

The inference assembly and safe angular derivatives follow the MIT-licensed
AnySolv Compact 0.1.0 eSCNMD backbone and rotation conventions (Meta Platforms,
Inc. and affiliates). Its Wigner-D convention credits e3nn 0.4.0.
"""

import torch
import torch.nn.functional as F
import warp as wp


@wp.kernel(enable_backward=False)
def _wp_split_n2e_wigner_rad_fwd(
    x: wp.array3d(dtype=wp.float32),       # [N, 9, C] L-major
    src_idx: wp.array(dtype=wp.int64),     # [E]
    dst_idx: wp.array(dtype=wp.int64),     # [E]
    w1: wp.array3d(dtype=wp.float32),      # [E, 3, 3]
    w2: wp.array3d(dtype=wp.float32),      # [E, 5, 5]
    rad: wp.array3d(dtype=wp.float32),     # [E, 6, 2*C] (m0: 0,1,2; m1: 3,4; m2: 5)
    out0: wp.array3d(dtype=wp.float32),    # [E, 3, 2*C]
    out1: wp.array3d(dtype=wp.float32),    # [E, 4, 2*C]
    out2: wp.array3d(dtype=wp.float32),    # [E, 2, 2*C]
    C: wp.int32,
):
    e, c = wp.tid()
    s = wp.int32(src_idx[e])
    d = wp.int32(dst_idx[e])

    # Load W1 and W2 into registers once for both src and dst!
    w1_00 = w1[e,0,0]
    w1_01 = w1[e,0,1]
    w1_02 = w1[e,0,2]
    w1_10 = w1[e,1,0]
    w1_11 = w1[e,1,1]
    w1_12 = w1[e,1,2]
    w1_20 = w1[e,2,0]
    w1_21 = w1[e,2,1]
    w1_22 = w1[e,2,2]

    w2_00 = w2[e,0,0]
    w2_01 = w2[e,0,1]
    w2_02 = w2[e,0,2]
    w2_03 = w2[e,0,3]
    w2_04 = w2[e,0,4]
    w2_10 = w2[e,1,0]
    w2_11 = w2[e,1,1]
    w2_12 = w2[e,1,2]
    w2_13 = w2[e,1,3]
    w2_14 = w2[e,1,4]
    w2_20 = w2[e,2,0]
    w2_21 = w2[e,2,1]
    w2_22 = w2[e,2,2]
    w2_23 = w2[e,2,3]
    w2_24 = w2[e,2,4]
    w2_30 = w2[e,3,0]
    w2_31 = w2[e,3,1]
    w2_32 = w2[e,3,2]
    w2_33 = w2[e,3,3]
    w2_34 = w2[e,3,4]
    w2_40 = w2[e,4,0]
    w2_41 = w2[e,4,1]
    w2_42 = w2[e,4,2]
    w2_43 = w2[e,4,3]
    w2_44 = w2[e,4,4]

    for side in range(2):
        idx = s if side == 0 else d
        c2 = c if side == 0 else c + C
        x0 = x[idx, 0, c]
        x1 = x[idx, 1, c]
        x2 = x[idx, 2, c]
        x3 = x[idx, 3, c]
        x4 = x[idx, 4, c]
        x5 = x[idx, 5, c]
        x6 = x[idx, 6, c]
        x7 = x[idx, 7, c]
        x8 = x[idx, 8, c]

        r_l1m0  = w1_10*x1 + w1_11*x2 + w1_12*x3
        r_l1mp1 = w1_20*x1 + w1_21*x2 + w1_22*x3
        r_l1mm1 = w1_00*x1 + w1_01*x2 + w1_02*x3

        r_l2m0  = w2_20*x4 + w2_21*x5 + w2_22*x6 + w2_23*x7 + w2_24*x8
        r_l2mp1 = w2_30*x4 + w2_31*x5 + w2_32*x6 + w2_33*x7 + w2_34*x8
        r_l2mm1 = w2_10*x4 + w2_11*x5 + w2_12*x6 + w2_13*x7 + w2_14*x8
        r_l2mp2 = w2_40*x4 + w2_41*x5 + w2_42*x6 + w2_43*x7 + w2_44*x8
        r_l2mm2 = w2_00*x4 + w2_01*x5 + w2_02*x6 + w2_03*x7 + w2_04*x8

        rd0 = rad[e, 0, c2]
        rd1 = rad[e, 1, c2]
        rd2 = rad[e, 2, c2]
        rd3 = rad[e, 3, c2]
        rd4 = rad[e, 4, c2]
        rd5 = rad[e, 5, c2]

        out0[e, 0, c2] = x0 * rd0
        out0[e, 1, c2] = r_l1m0 * rd1
        out0[e, 2, c2] = r_l2m0 * rd2

        out1[e, 0, c2] = r_l1mp1 * rd3
        out1[e, 1, c2] = r_l2mp1 * rd4
        out1[e, 2, c2] = r_l1mm1 * rd3
        out1[e, 3, c2] = r_l2mm1 * rd4

        out2[e, 0, c2] = r_l2mp2 * rd5
        out2[e, 1, c2] = r_l2mm2 * rd5


@wp.kernel(enable_backward=False)
def _wp_split_n2e_wigner_rad_bwd_dx_drad(
    go0: wp.array3d(dtype=wp.float32),     # [E, 3, 2*C]
    go1: wp.array3d(dtype=wp.float32),     # [E, 4, 2*C]
    go2: wp.array3d(dtype=wp.float32),     # [E, 2, 2*C]
    x: wp.array3d(dtype=wp.float32),       # [N, 9, C]
    src_idx: wp.array(dtype=wp.int64),     # [E]
    dst_idx: wp.array(dtype=wp.int64),     # [E]
    w1: wp.array3d(dtype=wp.float32),      # [E, 3, 3]
    w2: wp.array3d(dtype=wp.float32),      # [E, 5, 5]
    rad: wp.array3d(dtype=wp.float32),     # [E, 6, 2*C]
    grad_x: wp.array3d(dtype=wp.float32),  # [N, 9, C] zero-init
    grad_rad: wp.array3d(dtype=wp.float32),# [E, 6, 2*C]
    C: wp.int32,
):
    e, c = wp.tid()
    s = wp.int32(src_idx[e])
    d = wp.int32(dst_idx[e])

    w1_00 = w1[e,0,0]
    w1_01 = w1[e,0,1]
    w1_02 = w1[e,0,2]
    w1_10 = w1[e,1,0]
    w1_11 = w1[e,1,1]
    w1_12 = w1[e,1,2]
    w1_20 = w1[e,2,0]
    w1_21 = w1[e,2,1]
    w1_22 = w1[e,2,2]

    w2_00 = w2[e,0,0]
    w2_01 = w2[e,0,1]
    w2_02 = w2[e,0,2]
    w2_03 = w2[e,0,3]
    w2_04 = w2[e,0,4]
    w2_10 = w2[e,1,0]
    w2_11 = w2[e,1,1]
    w2_12 = w2[e,1,2]
    w2_13 = w2[e,1,3]
    w2_14 = w2[e,1,4]
    w2_20 = w2[e,2,0]
    w2_21 = w2[e,2,1]
    w2_22 = w2[e,2,2]
    w2_23 = w2[e,2,3]
    w2_24 = w2[e,2,4]
    w2_30 = w2[e,3,0]
    w2_31 = w2[e,3,1]
    w2_32 = w2[e,3,2]
    w2_33 = w2[e,3,3]
    w2_34 = w2[e,3,4]
    w2_40 = w2[e,4,0]
    w2_41 = w2[e,4,1]
    w2_42 = w2[e,4,2]
    w2_43 = w2[e,4,3]
    w2_44 = w2[e,4,4]

    for side in range(2):
        idx = s if side == 0 else d
        c2 = c if side == 0 else c + C
        x0 = x[idx, 0, c]
        x1 = x[idx, 1, c]
        x2 = x[idx, 2, c]
        x3 = x[idx, 3, c]
        x4 = x[idx, 4, c]
        x5 = x[idx, 5, c]
        x6 = x[idx, 6, c]
        x7 = x[idx, 7, c]
        x8 = x[idx, 8, c]

        r_l1m0  = w1_10*x1 + w1_11*x2 + w1_12*x3
        r_l1mp1 = w1_20*x1 + w1_21*x2 + w1_22*x3
        r_l1mm1 = w1_00*x1 + w1_01*x2 + w1_02*x3

        r_l2m0  = w2_20*x4 + w2_21*x5 + w2_22*x6 + w2_23*x7 + w2_24*x8
        r_l2mp1 = w2_30*x4 + w2_31*x5 + w2_32*x6 + w2_33*x7 + w2_34*x8
        r_l2mm1 = w2_10*x4 + w2_11*x5 + w2_12*x6 + w2_13*x7 + w2_14*x8
        r_l2mp2 = w2_40*x4 + w2_41*x5 + w2_42*x6 + w2_43*x7 + w2_44*x8
        r_l2mm2 = w2_00*x4 + w2_01*x5 + w2_02*x6 + w2_03*x7 + w2_04*x8

        g00 = go0[e, 0, c2]
        g01 = go0[e, 1, c2]
        g02 = go0[e, 2, c2]
        g10 = go1[e, 0, c2]
        g11 = go1[e, 1, c2]
        g12 = go1[e, 2, c2]
        g13 = go1[e, 3, c2]
        g20 = go2[e, 0, c2]
        g21 = go2[e, 1, c2]

        grad_rad[e, 0, c2] = g00 * x0
        grad_rad[e, 1, c2] = g01 * r_l1m0
        grad_rad[e, 2, c2] = g02 * r_l2m0
        grad_rad[e, 3, c2] = g10 * r_l1mp1 + g12 * r_l1mm1
        grad_rad[e, 4, c2] = g11 * r_l2mp1 + g13 * r_l2mm1
        grad_rad[e, 5, c2] = g20 * r_l2mp2 + g21 * r_l2mm2

        rd0 = rad[e, 0, c2]
        rd1 = rad[e, 1, c2]
        rd2 = rad[e, 2, c2]
        rd3 = rad[e, 3, c2]
        rd4 = rad[e, 4, c2]
        rd5 = rad[e, 5, c2]

        # Backprop through radial mul -> g_rot (L-ordered per l)
        wp.atomic_add(grad_x, idx, 0, c, g00 * rd0)

        gr_1m = g12 * rd3
        gr_10 = g01 * rd1
        gr_1p = g10 * rd3
        wp.atomic_add(grad_x, idx, 1, c, w1_00*gr_1m + w1_10*gr_10 + w1_20*gr_1p)
        wp.atomic_add(grad_x, idx, 2, c, w1_01*gr_1m + w1_11*gr_10 + w1_21*gr_1p)
        wp.atomic_add(grad_x, idx, 3, c, w1_02*gr_1m + w1_12*gr_10 + w1_22*gr_1p)

        gr_2mm = g21 * rd5
        gr_2m = g13 * rd4
        gr_20 = g02 * rd2
        gr_2p = g11 * rd4
        gr_2pp = g20 * rd5
        wp.atomic_add(grad_x, idx, 4, c, w2_00*gr_2mm + w2_10*gr_2m + w2_20*gr_20 + w2_30*gr_2p + w2_40*gr_2pp)
        wp.atomic_add(grad_x, idx, 5, c, w2_01*gr_2mm + w2_11*gr_2m + w2_21*gr_20 + w2_31*gr_2p + w2_41*gr_2pp)
        wp.atomic_add(grad_x, idx, 6, c, w2_02*gr_2mm + w2_12*gr_2m + w2_22*gr_20 + w2_32*gr_2p + w2_42*gr_2pp)
        wp.atomic_add(grad_x, idx, 7, c, w2_03*gr_2mm + w2_13*gr_2m + w2_23*gr_20 + w2_33*gr_2p + w2_43*gr_2pp)
        wp.atomic_add(grad_x, idx, 8, c, w2_04*gr_2mm + w2_14*gr_2m + w2_24*gr_20 + w2_34*gr_2p + w2_44*gr_2pp)


@wp.kernel(enable_backward=False)
def _wp_split_n2e_wigner_rad_bwd_dw(
    go0: wp.array3d(dtype=wp.float32),     # [E, 3, 2*C]
    go1: wp.array3d(dtype=wp.float32),     # [E, 4, 2*C]
    go2: wp.array3d(dtype=wp.float32),     # [E, 2, 2*C]
    x: wp.array3d(dtype=wp.float32),       # [N, 9, C]
    src_idx: wp.array(dtype=wp.int64),     # [E]
    dst_idx: wp.array(dtype=wp.int64),     # [E]
    rad: wp.array3d(dtype=wp.float32),     # [E, 6, 2*C]
    grad_w1: wp.array3d(dtype=wp.float32), # [E, 3, 3]
    grad_w2: wp.array3d(dtype=wp.float32), # [E, 5, 5]
    C: wp.int32,
):
    e, k = wp.tid()
    s = wp.int32(src_idx[e])
    d = wp.int32(dst_idx[e])
    acc = wp.float32(0.0)
    if k < 9:
        r = k // 3
        col = k % 3
        l_col = col + 1
        if r == 0:
            for c in range(C):
                acc += go1[e, 2, c] * rad[e, 3, c] * x[s, l_col, c] + go1[e, 2, c + C] * rad[e, 3, c + C] * x[d, l_col, c]
        elif r == 1:
            for c in range(C):
                acc += go0[e, 1, c] * rad[e, 1, c] * x[s, l_col, c] + go0[e, 1, c + C] * rad[e, 1, c + C] * x[d, l_col, c]
        else:
            for c in range(C):
                acc += go1[e, 0, c] * rad[e, 3, c] * x[s, l_col, c] + go1[e, 0, c + C] * rad[e, 3, c + C] * x[d, l_col, c]
        grad_w1[e, r, col] = acc
    else:
        k2 = k - 9
        r = k2 // 5
        col = k2 % 5
        l_col = col + 4
        if r == 0:
            for c in range(C):
                acc += go2[e, 1, c] * rad[e, 5, c] * x[s, l_col, c] + go2[e, 1, c + C] * rad[e, 5, c + C] * x[d, l_col, c]
        elif r == 1:
            for c in range(C):
                acc += go1[e, 3, c] * rad[e, 4, c] * x[s, l_col, c] + go1[e, 3, c + C] * rad[e, 4, c + C] * x[d, l_col, c]
        elif r == 2:
            for c in range(C):
                acc += go0[e, 2, c] * rad[e, 2, c] * x[s, l_col, c] + go0[e, 2, c + C] * rad[e, 2, c + C] * x[d, l_col, c]
        elif r == 3:
            for c in range(C):
                acc += go1[e, 1, c] * rad[e, 4, c] * x[s, l_col, c] + go1[e, 1, c + C] * rad[e, 4, c + C] * x[d, l_col, c]
        else:
            for c in range(C):
                acc += go2[e, 0, c] * rad[e, 5, c] * x[s, l_col, c] + go2[e, 0, c + C] * rad[e, 5, c + C] * x[d, l_col, c]
        grad_w2[e, r, col] = acc


@wp.kernel(enable_backward=False)
def _wp_split_gate_act_fwd(
    y0: wp.array3d(dtype=wp.float32),      # [E, 5, C] (0=g1, 1=g2, 2=l0m0, 3=l1m0, 4=l2m0)
    y1: wp.array3d(dtype=wp.float32),      # [E, 4, C]
    y2: wp.array3d(dtype=wp.float32),      # [E, 2, C]
    a0: wp.array3d(dtype=wp.float32),      # [E, 3, C]
    a1: wp.array3d(dtype=wp.float32),      # [E, 4, C]
    a2: wp.array3d(dtype=wp.float32),      # [E, 2, C]
):
    e, c = wp.tid()
    sg1 = wp.float32(1.0) / (wp.float32(1.0) + wp.exp(-y0[e, 0, c]))
    sg2 = wp.float32(1.0) / (wp.float32(1.0) + wp.exp(-y0[e, 1, c]))
    v0 = y0[e, 2, c]
    sv0 = wp.float32(1.0) / (wp.float32(1.0) + wp.exp(-v0))
    a0[e, 0, c] = v0 * sv0
    a0[e, 1, c] = y0[e, 3, c] * sg1
    a0[e, 2, c] = y0[e, 4, c] * sg2
    a1[e, 0, c] = y1[e, 0, c] * sg1
    a1[e, 1, c] = y1[e, 1, c] * sg2
    a1[e, 2, c] = y1[e, 2, c] * sg1
    a1[e, 3, c] = y1[e, 3, c] * sg2
    a2[e, 0, c] = y2[e, 0, c] * sg2
    a2[e, 1, c] = y2[e, 1, c] * sg2


@wp.kernel(enable_backward=False)
def _wp_split_gate_act_bwd(
    ga0: wp.array3d(dtype=wp.float32),     # [E, 3, C]
    ga1: wp.array3d(dtype=wp.float32),     # [E, 4, C]
    ga2: wp.array3d(dtype=wp.float32),     # [E, 2, C]
    y0: wp.array3d(dtype=wp.float32),      # [E, 5, C]
    y1: wp.array3d(dtype=wp.float32),      # [E, 4, C]
    y2: wp.array3d(dtype=wp.float32),      # [E, 2, C]
    gy0: wp.array3d(dtype=wp.float32),     # [E, 5, C]
    gy1: wp.array3d(dtype=wp.float32),     # [E, 4, C]
    gy2: wp.array3d(dtype=wp.float32),     # [E, 2, C]
):
    e, c = wp.tid()
    sg1 = wp.float32(1.0) / (wp.float32(1.0) + wp.exp(-y0[e, 0, c]))
    sg2 = wp.float32(1.0) / (wp.float32(1.0) + wp.exp(-y0[e, 1, c]))
    v0 = y0[e, 2, c]
    sv0 = wp.float32(1.0) / (wp.float32(1.0) + wp.exp(-v0))

    g_a00 = ga0[e, 0, c]
    g_a01 = ga0[e, 1, c]
    g_a02 = ga0[e, 2, c]
    g_a10 = ga1[e, 0, c]
    g_a11 = ga1[e, 1, c]
    g_a12 = ga1[e, 2, c]
    g_a13 = ga1[e, 3, c]
    g_a20 = ga2[e, 0, c]
    g_a21 = ga2[e, 1, c]

    d_sg1 = g_a01 * y0[e, 3, c] + g_a10 * y1[e, 0, c] + g_a12 * y1[e, 2, c]
    d_sg2 = g_a02 * y0[e, 4, c] + g_a11 * y1[e, 1, c] + g_a13 * y1[e, 3, c] + g_a20 * y2[e, 0, c] + g_a21 * y2[e, 1, c]

    gy0[e, 0, c] = d_sg1 * sg1 * (wp.float32(1.0) - sg1)
    gy0[e, 1, c] = d_sg2 * sg2 * (wp.float32(1.0) - sg2)
    gy0[e, 2, c] = g_a00 * sv0 * (wp.float32(1.0) + v0 * (wp.float32(1.0) - sv0))
    gy0[e, 3, c] = g_a01 * sg1
    gy0[e, 4, c] = g_a02 * sg2

    gy1[e, 0, c] = g_a10 * sg1
    gy1[e, 1, c] = g_a11 * sg2
    gy1[e, 2, c] = g_a12 * sg1
    gy1[e, 3, c] = g_a13 * sg2

    gy2[e, 0, c] = g_a20 * sg2
    gy2[e, 1, c] = g_a21 * sg2


@wp.kernel(enable_backward=False)
def _wp_split_wigner_inv_scatter_fwd(
    z0: wp.array3d(dtype=wp.float32),      # [E, 3, C]
    z1: wp.array3d(dtype=wp.float32),      # [E, 4, C]
    z2: wp.array3d(dtype=wp.float32),      # [E, 2, C]
    dst_idx: wp.array(dtype=wp.int64),     # [E]
    w1_inv: wp.array3d(dtype=wp.float32),  # [E, 3, 3]
    w2_inv: wp.array3d(dtype=wp.float32),  # [E, 5, 5]
    env: wp.array(dtype=wp.float32),       # [E]
    out_node: wp.array3d(dtype=wp.float32),# [N, 9, C] zero-init
):
    e, c = wp.tid()
    d = wp.int32(dst_idx[e])
    wp.atomic_add(out_node, d, 0, c, env[e] * z0[e, 0, c])

    a0 = z1[e, 2, c]
    a1 = z0[e, 1, c]
    a2 = z1[e, 0, c]
    wp.atomic_add(out_node, d, 1, c, w1_inv[e,0,0]*a0 + w1_inv[e,0,1]*a1 + w1_inv[e,0,2]*a2)
    wp.atomic_add(out_node, d, 2, c, w1_inv[e,1,0]*a0 + w1_inv[e,1,1]*a1 + w1_inv[e,1,2]*a2)
    wp.atomic_add(out_node, d, 3, c, w1_inv[e,2,0]*a0 + w1_inv[e,2,1]*a1 + w1_inv[e,2,2]*a2)

    m0 = z2[e, 1, c]
    m1 = z1[e, 3, c]
    m2 = z0[e, 2, c]
    m3 = z1[e, 1, c]
    m4 = z2[e, 0, c]
    wp.atomic_add(out_node, d, 4, c, w2_inv[e,0,0]*m0 + w2_inv[e,0,1]*m1 + w2_inv[e,0,2]*m2 + w2_inv[e,0,3]*m3 + w2_inv[e,0,4]*m4)
    wp.atomic_add(out_node, d, 5, c, w2_inv[e,1,0]*m0 + w2_inv[e,1,1]*m1 + w2_inv[e,1,2]*m2 + w2_inv[e,1,3]*m3 + w2_inv[e,1,4]*m4)
    wp.atomic_add(out_node, d, 6, c, w2_inv[e,2,0]*m0 + w2_inv[e,2,1]*m1 + w2_inv[e,2,2]*m2 + w2_inv[e,2,3]*m3 + w2_inv[e,2,4]*m4)
    wp.atomic_add(out_node, d, 7, c, w2_inv[e,3,0]*m0 + w2_inv[e,3,1]*m1 + w2_inv[e,3,2]*m2 + w2_inv[e,3,3]*m3 + w2_inv[e,3,4]*m4)
    wp.atomic_add(out_node, d, 8, c, w2_inv[e,4,0]*m0 + w2_inv[e,4,1]*m1 + w2_inv[e,4,2]*m2 + w2_inv[e,4,3]*m3 + w2_inv[e,4,4]*m4)


@wp.kernel(enable_backward=False)
def _wp_split_wigner_inv_scatter_bwd_dz(
    grad_node: wp.array3d(dtype=wp.float32),
    dst_idx: wp.array(dtype=wp.int64),
    w1_inv: wp.array3d(dtype=wp.float32),
    w2_inv: wp.array3d(dtype=wp.float32),
    env: wp.array(dtype=wp.float32),
    gz0: wp.array3d(dtype=wp.float32),
    gz1: wp.array3d(dtype=wp.float32),
    gz2: wp.array3d(dtype=wp.float32),
):
    e, c = wp.tid()
    d = wp.int32(dst_idx[e])
    gz0[e, 0, c] = env[e] * grad_node[d, 0, c]

    g1 = grad_node[d, 1, c]
    g2 = grad_node[d, 2, c]
    g3 = grad_node[d, 3, c]
    gz1[e, 2, c] = w1_inv[e,0,0]*g1 + w1_inv[e,1,0]*g2 + w1_inv[e,2,0]*g3
    gz0[e, 1, c] = w1_inv[e,0,1]*g1 + w1_inv[e,1,1]*g2 + w1_inv[e,2,1]*g3
    gz1[e, 0, c] = w1_inv[e,0,2]*g1 + w1_inv[e,1,2]*g2 + w1_inv[e,2,2]*g3

    g4 = grad_node[d, 4, c]
    g5 = grad_node[d, 5, c]
    g6 = grad_node[d, 6, c]
    g7 = grad_node[d, 7, c]
    g8 = grad_node[d, 8, c]
    gz2[e, 1, c] = w2_inv[e,0,0]*g4 + w2_inv[e,1,0]*g5 + w2_inv[e,2,0]*g6 + w2_inv[e,3,0]*g7 + w2_inv[e,4,0]*g8
    gz1[e, 3, c] = w2_inv[e,0,1]*g4 + w2_inv[e,1,1]*g5 + w2_inv[e,2,1]*g6 + w2_inv[e,3,1]*g7 + w2_inv[e,4,1]*g8
    gz0[e, 2, c] = w2_inv[e,0,2]*g4 + w2_inv[e,1,2]*g5 + w2_inv[e,2,2]*g6 + w2_inv[e,3,2]*g7 + w2_inv[e,4,2]*g8
    gz1[e, 1, c] = w2_inv[e,0,3]*g4 + w2_inv[e,1,3]*g5 + w2_inv[e,2,3]*g6 + w2_inv[e,3,3]*g7 + w2_inv[e,4,3]*g8
    gz2[e, 0, c] = w2_inv[e,0,4]*g4 + w2_inv[e,1,4]*g5 + w2_inv[e,2,4]*g6 + w2_inv[e,3,4]*g7 + w2_inv[e,4,4]*g8


@wp.kernel(enable_backward=False)
def _wp_split_wigner_inv_scatter_bwd_dw(
    grad_node: wp.array3d(dtype=wp.float32),
    z0: wp.array3d(dtype=wp.float32),
    z1: wp.array3d(dtype=wp.float32),
    z2: wp.array3d(dtype=wp.float32),
    dst_idx: wp.array(dtype=wp.int64),
    grad_w1_inv: wp.array3d(dtype=wp.float32),
    grad_w2_inv: wp.array3d(dtype=wp.float32),
    grad_env: wp.array(dtype=wp.float32),
    C: wp.int32,
):
    e, k = wp.tid()
    d = wp.int32(dst_idx[e])
    acc = wp.float32(0.0)
    if k == 0:
        for c in range(C):
            acc += grad_node[d, 0, c] * z0[e, 0, c]
        grad_env[e] = acc
    elif k < 10:
        k1 = k - 1
        r = k1 // 3
        col = k1 % 3
        l_row = r + 1
        if col == 0:
            for c in range(C): acc += grad_node[d, l_row, c] * z1[e, 2, c]
        elif col == 1:
            for c in range(C): acc += grad_node[d, l_row, c] * z0[e, 1, c]
        else:
            for c in range(C): acc += grad_node[d, l_row, c] * z1[e, 0, c]
        grad_w1_inv[e, r, col] = acc
    else:
        k2 = k - 10
        r = k2 // 5
        col = k2 % 5
        l_row = r + 4
        if col == 0:
            for c in range(C): acc += grad_node[d, l_row, c] * z2[e, 1, c]
        elif col == 1:
            for c in range(C): acc += grad_node[d, l_row, c] * z1[e, 3, c]
        elif col == 2:
            for c in range(C): acc += grad_node[d, l_row, c] * z0[e, 2, c]
        elif col == 3:
            for c in range(C): acc += grad_node[d, l_row, c] * z1[e, 1, c]
        else:
            for c in range(C): acc += grad_node[d, l_row, c] * z2[e, 0, c]
        grad_w2_inv[e, r, col] = acc

@wp.kernel(enable_backward=False)
def _wp_edge_degree_scatter_fwd(
    radial: wp.array3d(dtype=wp.float32),     # [E, 3, C] (m=0 for l=0,1,2)
    dst_idx: wp.array(dtype=wp.int64),        # [E]
    w1_inv: wp.array3d(dtype=wp.float32),     # [E, 3, 3] (env folded in)
    w2_inv: wp.array3d(dtype=wp.float32),     # [E, 5, 5] (env folded in)
    env: wp.array(dtype=wp.float32),          # [E]
    inv_rescale: wp.float32,
    out_node: wp.array3d(dtype=wp.float32),   # [N, 9, C] (already contains x!)
):
    e, c = wp.tid()
    d = wp.int32(dst_idx[e])
    r0 = radial[e, 0, c] * inv_rescale
    r1 = radial[e, 1, c] * inv_rescale
    r2 = radial[e, 2, c] * inv_rescale
    # l=0: col 0 -> env
    wp.atomic_add(out_node, d, 0, c, env[e] * r0)
    # l=1: m=0 is col 1 of w1_inv (since l1m-1=0, l1m0=1, l1m1=2)
    wp.atomic_add(out_node, d, 1, c, w1_inv[e, 0, 1] * r1)
    wp.atomic_add(out_node, d, 2, c, w1_inv[e, 1, 1] * r1)
    wp.atomic_add(out_node, d, 3, c, w1_inv[e, 2, 1] * r1)
    # l=2: m=0 is col 2 of w2_inv (since l2m-2=0, l2m-1=1, l2m0=2, l2m1=3, l2m2=4)
    wp.atomic_add(out_node, d, 4, c, w2_inv[e, 0, 2] * r2)
    wp.atomic_add(out_node, d, 5, c, w2_inv[e, 1, 2] * r2)
    wp.atomic_add(out_node, d, 6, c, w2_inv[e, 2, 2] * r2)
    wp.atomic_add(out_node, d, 7, c, w2_inv[e, 3, 2] * r2)
    wp.atomic_add(out_node, d, 8, c, w2_inv[e, 4, 2] * r2)


@wp.kernel(enable_backward=False)
def _wp_edge_degree_scatter_bwd_dr(
    grad_node: wp.array3d(dtype=wp.float32),  # [N, 9, C]
    dst_idx: wp.array(dtype=wp.int64),        # [E]
    w1_inv: wp.array3d(dtype=wp.float32),     # [E, 3, 3]
    w2_inv: wp.array3d(dtype=wp.float32),     # [E, 5, 5]
    env: wp.array(dtype=wp.float32),          # [E]
    inv_rescale: wp.float32,
    grad_radial: wp.array3d(dtype=wp.float32),# [E, 3, C]
):
    e, c = wp.tid()
    d = wp.int32(dst_idx[e])
    grad_radial[e, 0, c] = inv_rescale * env[e] * grad_node[d, 0, c]
    grad_radial[e, 1, c] = inv_rescale * (w1_inv[e,0,1]*grad_node[d,1,c] + w1_inv[e,1,1]*grad_node[d,2,c] + w1_inv[e,2,1]*grad_node[d,3,c])
    grad_radial[e, 2, c] = inv_rescale * (w2_inv[e,0,2]*grad_node[d,4,c] + w2_inv[e,1,2]*grad_node[d,5,c] + w2_inv[e,2,2]*grad_node[d,6,c] + w2_inv[e,3,2]*grad_node[d,7,c] + w2_inv[e,4,2]*grad_node[d,8,c])


@wp.kernel(enable_backward=False)
def _wp_edge_degree_scatter_bwd_dw(
    grad_node: wp.array3d(dtype=wp.float32),  # [N, 9, C]
    radial: wp.array3d(dtype=wp.float32),     # [E, 3, C]
    dst_idx: wp.array(dtype=wp.int64),        # [E]
    inv_rescale: wp.float32,
    grad_w1_inv: wp.array3d(dtype=wp.float32),# [E, 3, 3] (zeros outside col 1)
    grad_w2_inv: wp.array3d(dtype=wp.float32),# [E, 5, 5] (zeros outside col 2)
    grad_env: wp.array(dtype=wp.float32),     # [E]
    C: wp.int32,
):
    # Launch (E, 9) threads: k=0 -> env, k=1..3 -> w1_inv[:, 1], k=4..8 -> w2_inv[:, 2]
    e, k = wp.tid()
    d = wp.int32(dst_idx[e])
    acc = wp.float32(0.0)
    if k == 0:
        for c in range(C):
            acc += grad_node[d, 0, c] * radial[e, 0, c]
        grad_env[e] = acc * inv_rescale
    elif k < 4:
        r = k - 1
        for c in range(C):
            acc += grad_node[d, k, c] * radial[e, 1, c]
        grad_w1_inv[e, r, 1] = acc * inv_rescale
    else:
        r = k - 4
        for c in range(C):
            acc += grad_node[d, k, c] * radial[e, 2, c]
        grad_w2_inv[e, r, 2] = acc * inv_rescale


def _vf(t):
    return wp.from_torch(t.detach(), dtype=wp.float32, requires_grad=False, return_ctype=True)

def _vi(t):
    return wp.from_torch(t.detach(), dtype=wp.int64, requires_grad=False, return_ctype=True)


class WarpSplitN2ERadFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, x, src_idx, dst_idx, w1, w2, rad, warp_stream):
        ctx.warp_stream = warp_stream
        E = src_idx.shape[0]
        C = x.shape[2]
        x = x.contiguous()
        w1 = w1.contiguous()
        w2 = w2.contiguous()
        rad3 = rad.contiguous().view(E, 6, 2 * C)
        out0 = torch.empty((E, 3, 2 * C), dtype=x.dtype, device=x.device)
        out1 = torch.empty((E, 4, 2 * C), dtype=x.dtype, device=x.device)
        out2 = torch.empty((E, 2, 2 * C), dtype=x.dtype, device=x.device)
        wp.launch(_wp_split_n2e_wigner_rad_fwd, dim=(E, C), device=str(x.device), stream=warp_stream,
                  inputs=[_vf(x), _vi(src_idx), _vi(dst_idx), _vf(w1), _vf(w2), _vf(rad3),
                          _vf(out0), _vf(out1), _vf(out2), C])
        ctx.save_for_backward(x, src_idx, dst_idx, w1, w2, rad3)
        return out0, out1, out2

    @staticmethod
    def backward(ctx, go0, go1, go2):
        x, src_idx, dst_idx, w1, w2, rad3 = ctx.saved_tensors
        E = src_idx.shape[0]
        C = x.shape[2]
        go0 = go0.contiguous()
        go1 = go1.contiguous()
        go2 = go2.contiguous()
        grad_x = torch.zeros_like(x)
        grad_rad = torch.empty_like(rad3)
        grad_w1 = torch.empty_like(w1)
        grad_w2 = torch.empty_like(w2)
        wp.launch(_wp_split_n2e_wigner_rad_bwd_dx_drad, dim=(E, C), device=str(x.device), stream=ctx.warp_stream,
                  inputs=[_vf(go0), _vf(go1), _vf(go2), _vf(x), _vi(src_idx), _vi(dst_idx),
                          _vf(w1), _vf(w2), _vf(rad3), _vf(grad_x), _vf(grad_rad), C])
        wp.launch(_wp_split_n2e_wigner_rad_bwd_dw, dim=(E, 34), device=str(x.device), stream=ctx.warp_stream,
                  inputs=[_vf(go0), _vf(go1), _vf(go2), _vf(x), _vi(src_idx), _vi(dst_idx),
                          _vf(rad3), _vf(grad_w1), _vf(grad_w2), C])
        return grad_x, None, None, grad_w1, grad_w2, grad_rad.view(E, -1), None


class WarpSplitGateActFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, y0, y1, y2, warp_stream):
        ctx.warp_stream = warp_stream
        E = y0.shape[0]
        C = y0.shape[2]
        y0 = y0.contiguous()
        y1 = y1.contiguous()
        y2 = y2.contiguous()
        a0 = torch.empty((E, 3, C), dtype=y0.dtype, device=y0.device)
        a1 = torch.empty((E, 4, C), dtype=y0.dtype, device=y0.device)
        a2 = torch.empty((E, 2, C), dtype=y0.dtype, device=y0.device)
        wp.launch(_wp_split_gate_act_fwd, dim=(E, C), device=str(y0.device), stream=warp_stream,
                  inputs=[_vf(y0), _vf(y1), _vf(y2), _vf(a0), _vf(a1), _vf(a2)])
        ctx.save_for_backward(y0, y1, y2)
        return a0, a1, a2

    @staticmethod
    def backward(ctx, ga0, ga1, ga2):
        y0, y1, y2 = ctx.saved_tensors
        E = y0.shape[0]
        C = y0.shape[2]
        ga0 = ga0.contiguous()
        ga1 = ga1.contiguous()
        ga2 = ga2.contiguous()
        gy0 = torch.empty_like(y0)
        gy1 = torch.empty_like(y1)
        gy2 = torch.empty_like(y2)
        wp.launch(_wp_split_gate_act_bwd, dim=(E, C), device=str(y0.device), stream=ctx.warp_stream,
                  inputs=[_vf(ga0), _vf(ga1), _vf(ga2), _vf(y0), _vf(y1), _vf(y2),
                          _vf(gy0), _vf(gy1), _vf(gy2)])
        return gy0, gy1, gy2, None


class WarpSplitWignerInvScatterFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, z0, z1, z2, dst_idx, w1_inv, w2_inv, env, num_nodes, warp_stream):
        ctx.warp_stream = warp_stream
        E = dst_idx.shape[0]
        C = z0.shape[2]
        z0 = z0.contiguous()
        z1 = z1.contiguous()
        z2 = z2.contiguous()
        w1_inv = w1_inv.contiguous()
        w2_inv = w2_inv.contiguous()
        env = env.contiguous()
        out_node = torch.zeros((num_nodes, 9, C), dtype=z0.dtype, device=z0.device)
        wp.launch(_wp_split_wigner_inv_scatter_fwd, dim=(E, C), device=str(z0.device), stream=warp_stream,
                  inputs=[_vf(z0), _vf(z1), _vf(z2), _vi(dst_idx), _vf(w1_inv), _vf(w2_inv), _vf(env), _vf(out_node)])
        ctx.save_for_backward(z0, z1, z2, dst_idx, w1_inv, w2_inv, env)
        return out_node

    @staticmethod
    def backward(ctx, grad_node):
        z0, z1, z2, dst_idx, w1_inv, w2_inv, env = ctx.saved_tensors
        E = dst_idx.shape[0]
        C = z0.shape[2]
        grad_node = grad_node.contiguous()
        gz0 = torch.empty_like(z0)
        gz1 = torch.empty_like(z1)
        gz2 = torch.empty_like(z2)
        grad_w1_inv = torch.empty_like(w1_inv)
        grad_w2_inv = torch.empty_like(w2_inv)
        grad_env = torch.empty_like(env)
        wp.launch(_wp_split_wigner_inv_scatter_bwd_dz, dim=(E, C), device=str(z0.device), stream=ctx.warp_stream,
                  inputs=[_vf(grad_node), _vi(dst_idx), _vf(w1_inv), _vf(w2_inv), _vf(env),
                          _vf(gz0), _vf(gz1), _vf(gz2)])
        wp.launch(_wp_split_wigner_inv_scatter_bwd_dw, dim=(E, 35), device=str(z0.device), stream=ctx.warp_stream,
                  inputs=[_vf(grad_node), _vf(z0), _vf(z1), _vf(z2), _vi(dst_idx),
                          _vf(grad_w1_inv), _vf(grad_w2_inv), _vf(grad_env), C])
        return gz0, gz1, gz2, None, grad_w1_inv, grad_w2_inv, grad_env, None, None

class WarpEdgeDegreeScatterFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, x, radial, dst_idx, w1_inv, w2_inv, env, inv_rescale, warp_stream):
        ctx.warp_stream = warp_stream
        E = dst_idx.shape[0]
        C = x.shape[2]
        radial = radial.contiguous()
        w1_inv = w1_inv.contiguous()
        w2_inv = w2_inv.contiguous()
        env = env.contiguous()
        out_node = x.clone()
        wp.launch(_wp_edge_degree_scatter_fwd, dim=(E, C), device=str(x.device), stream=warp_stream,
                  inputs=[_vf(radial), _vi(dst_idx), _vf(w1_inv), _vf(w2_inv), _vf(env), float(inv_rescale), _vf(out_node)])
        ctx.save_for_backward(radial, dst_idx, w1_inv, w2_inv, env)
        ctx.inv_rescale = float(inv_rescale)
        return out_node

    @staticmethod
    def backward(ctx, grad_node):
        radial, dst_idx, w1_inv, w2_inv, env = ctx.saved_tensors
        E = dst_idx.shape[0]
        C = radial.shape[2]
        grad_node = grad_node.contiguous()
        grad_radial = torch.empty_like(radial)
        grad_w1_inv = torch.zeros_like(w1_inv)
        grad_w2_inv = torch.zeros_like(w2_inv)
        grad_env = torch.empty_like(env)
        wp.launch(_wp_edge_degree_scatter_bwd_dr, dim=(E, C), device=str(radial.device), stream=ctx.warp_stream,
                  inputs=[_vf(grad_node), _vi(dst_idx), _vf(w1_inv), _vf(w2_inv), _vf(env), ctx.inv_rescale, _vf(grad_radial)])
        wp.launch(_wp_edge_degree_scatter_bwd_dw, dim=(E, 9), device=str(radial.device), stream=ctx.warp_stream,
                  inputs=[_vf(grad_node), _vf(radial), _vi(dst_idx), ctx.inv_rescale, _vf(grad_w1_inv), _vf(grad_w2_inv), _vf(grad_env), C])
        return grad_node, grad_radial, None, grad_w1_inv, grad_w2_inv, grad_env, None, None

class _AngleFactors(torch.autograd.Function):
    """Trigonometric factors with the pinned AnySolv Safeacos/Safeatan2 gradients."""

    @staticmethod
    def forward(ctx, x, y, z):
        radius = torch.hypot(x, z)
        is_pole = radius == 0.
        scale = torch.where(is_pole, 1., radius)
        # atan2(±0, ±0) chooses the signed last-axis quadrants.
        ca = torch.where(is_pole, torch.where(torch.signbit(z), -1., 1.), z / scale)
        sa = torch.where(is_pole, torch.zeros_like(x), -x / scale)
        cb = y
        sb = -(1. - y.square()).clamp_min(0.).sqrt()
        ctx.save_for_backward(x, y, z, ca, sa, sb)
        return cb, sb, ca, sa

    @staticmethod
    def backward(ctx, dcb, dsb, dca, dsa):
        x, y, z, ca, sa, sb = ctx.saved_tensors
        db = -dcb * sb + dsb * y
        clipped_y = y.clamp(-1. + 1.e-7, 1. - 1.e-7)
        dy = db / (1. - clipped_y.square()).sqrt().clamp_min(1.e-7)
        da = (-dca * sa + dsa * ca) / (x.square() + z.square()).clamp_min(1.e-7)
        return -da * z, dy, da * x


def build_fast_wigner_fn(Jd1, Jd2):
    # Verify exact algebraic formulas for l=1 (3x3) and l=2 (5x5):
    # Xb(b) = I0 + cb*C1 + sb*S1 + c2b*C2 + s2b*S2
    # So Yb(b) = J @ Xb(b) @ J = (J@I0@J) + cb*(J@C1@J) + sb*(J@S1@J) + c2b*(J@C2@J) + s2b*(J@S2@J)!
    # That's just a 3-term or 5-term linear combination of constant matrices, then 1 tiny matmul @ Xc(a)!!
    def basis_mats(lv, J):
        n = 2 * lv + 1
        # frequencies: lv, lv-1, ..., -lv
        # M[i, i] = cos(f_i * b), M[i, n-1-i] = sin(f_i * b)
        # Note for f=0: M[lv, lv] = 1 (cos 0), sin 0 = 0
        # Decompose into coeffs of (1, cb, sb, c2b, s2b)
        mats = {}
        for name in ("one", "cb", "sb", "c2b", "s2b"):
            mats[name] = torch.zeros((n, n), dtype=J.dtype, device=J.device)
        for i, f in enumerate(range(lv, -lv - 1, -1)):
            j = n - 1 - i
            af = abs(f)
            sgn = 1.0 if f > 0 else (-1.0 if f < 0 else 0.0)
            if af == 0:
                mats["one"][i, i] = 1.0
            elif af == 1:
                mats["cb"][i, i] = 1.0
                mats["sb"][i, j] = sgn
            elif af == 2:
                mats["c2b"][i, i] = 1.0
                mats["s2b"][i, j] = sgn
        return {k: (J @ v @ J).contiguous() for k, v in mats.items()}

    Y1 = basis_mats(1, Jd1)
    Y2 = basis_mats(2, Jd2)
    # Stack constant bases: B1 [3, 9] for (one, cb, sb), B2 [5, 25] for (one, cb, sb, c2b, s2b)
    B1 = torch.stack([Y1["one"].reshape(-1), Y1["cb"].reshape(-1), Y1["sb"].reshape(-1)], dim=0)  # [3, 9]
    B2 = torch.stack([Y2["one"].reshape(-1), Y2["cb"].reshape(-1), Y2["sb"].reshape(-1), Y2["c2b"].reshape(-1), Y2["s2b"].reshape(-1)], dim=0)  # [5, 25]
    # Also Xc(a) = linear combination of (one, ca, sa) for l=1, and (one, ca, sa, c2a, s2a) for l=2!
    C1_mats = basis_mats(1, torch.eye(3, dtype=Jd1.dtype, device=Jd1.device))
    C2_mats = basis_mats(2, torch.eye(5, dtype=Jd2.dtype, device=Jd2.device))
    A1 = torch.stack([C1_mats["one"].reshape(-1), C1_mats["cb"].reshape(-1), C1_mats["sb"].reshape(-1)], dim=0)  # [3, 9]
    A2 = torch.stack([C2_mats["one"].reshape(-1), C2_mats["cb"].reshape(-1), C2_mats["sb"].reshape(-1), C2_mats["c2b"].reshape(-1), C2_mats["s2b"].reshape(-1)], dim=0)  # [5, 25]

    def compute(edge_vec):
        x, y, z = F.normalize(edge_vec).clamp(-1., 1.).unbind(dim=1)
        cb, sb, ca, sa = _AngleFactors.apply(x, y, z)
        c2b = 2.0 * cb * cb - 1.0
        s2b = 2.0 * sb * cb
        c2a = ca * ca - sa * sa
        s2a = 2.0 * sa * ca
        one = torch.ones_like(cb)

        vb1 = torch.stack((one, cb, sb), dim=1)                 # [E, 3]
        va1 = torch.stack((one, ca, sa), dim=1)                 # [E, 3]
        Yb1 = (vb1 @ B1).view(-1, 3, 3)
        Xc1 = (va1 @ A1).view(-1, 3, 3)
        W1 = torch.bmm(Yb1, Xc1)                                # [E, 3, 3]

        vb2 = torch.stack((one, cb, sb, c2b, s2b), dim=1)       # [E, 5]
        va2 = torch.stack((one, ca, sa, c2a, s2a), dim=1)       # [E, 5]
        Yb2 = (vb2 @ B2).view(-1, 5, 5)
        Xc2 = (va2 @ A2).view(-1, 5, 5)
        W2 = torch.bmm(Yb2, Xc2)                                # [E, 5, 5]
        return W1, W2

    return compute


_EDGE_BUCKET = 64


def edge_capacity(count, retained=0):
    if count <= retained:
        return retained
    return ((count + _EDGE_BUCKET - 1) // _EDGE_BUCKET + 1) * _EDGE_BUCKET


def fill_edges(target, mask, edges):
    count = edges.shape[1]
    target[:, :count].copy_(edges, non_blocking=True)
    target[:, count:].zero_()
    mask[:count].fill_(1.)
    mask[count:].zero_()


class WarpWeights:
    """Only the Warp-specific rearrangements of the resident canonical model."""

    def __init__(self, backbone):
        from anysolv._backbone.nn.unified_radial import UnifiedRadialMLP

        self.blocks = tuple(self._block_weights(block.edge_wise) for block in backbone.blocks)
        functions = [block.edge_wise.so2_conv_1.rad_func for block in backbone.blocks]
        self.radial = UnifiedRadialMLP(functions)

    @staticmethod
    @torch.no_grad()
    def _block_weights(edgewise):
        result = []
        for convolution in (edgewise.so2_conv_1, edgewise.so2_conv_2):
            for layer in convolution.so2_m_conv:
                real, imaginary = layer.fc.weight.split(layer.out_channels_half, dim=0)
                result.append(torch.cat((torch.cat((real.T, imaginary.T), dim=1),
                                         torch.cat((-imaginary.T, real.T), dim=1)), dim=0))
        return tuple(result)


class WarpCompact:
    def __init__(self, model, data, static, *, derived=None):
        from pes_net_cuda_failure import require_warp_cuda, warp_distribution_version

        require_warp_cuda(static['atomic_numbers'].device, wp)
        if wp.__version__ != '1.19.0' or warp_distribution_version() != '1.19.0+cu12':
            raise RuntimeError('Unsupported Warp version for the AnySolv Split-M kernels')
        if not model._prepared:
            model._prepare(data)
        self.bb = backbone = model.backbone
        channels = int(backbone.sphere_channels)
        if (backbone.lmax, backbone.mmax, channels, len(backbone.blocks)) != (2, 2, 128, 4):
            raise ValueError('Unsupported AnySolv Compact Warp layout')
        wp.init()
        self.version = warp_distribution_version()
        self.device = static['atomic_numbers'].device
        self.count = len(static['atomic_numbers'])
        self.channels = channels
        self.head = model.output_heads['efs']
        self.mean = float(model.norm['energy']['mean'])
        self.rmsd = float(model.norm['energy']['rmsd'])
        self.system_rows = static['batch']
        self.system_count = static['natoms'].shape[0]
        if self.system_count > 1 and self.head.reduce != 'sum':
            raise ValueError('Unsupported AnySolv Compact Warp batch energy reduction')
        self.gate = static['solvent'][:, -1] if self.head.solvent_output_gate else 1.
        self.dummy_vector = torch.tensor([[10., 0., 0.]], dtype=torch.float32, device=self.device)
        self.wigner = build_fast_wigner_fn(backbone.Jd_1, backbone.Jd_2)
        self.derived = derived if derived is not None else WarpWeights(backbone)
        self.graph = None
        with torch.no_grad():
            csd = backbone.csd_embedding(static['charge'], static['spin'], static['dataset'], static['solvent'])
            self.system = csd[static['batch']].contiguous()
            numbers = static['atomic_numbers']
            self.node = (backbone.sphere_embedding(numbers) + self.system).contiguous()
            self.source = backbone.source_embedding(numbers).contiguous()
            self.target = backbone.target_embedding(numbers).contiguous()

    def _edgewise(self, edgewise, weights, node, radial, edges, w1, w2, inv1, inv2, envelope, stream):
        n, c = edges.shape[1], self.channels
        c1, c2 = edgewise.so2_conv_1, edgewise.so2_conv_2
        x0, x1, x2 = WarpSplitN2ERadFn.apply(node, edges[0], edges[1], w1, w2, radial, stream)
        y0 = F.linear(x0.view(n, 6 * c), c1.fc_m0.weight, c1.fc_m0.bias).view(n, 5, c)
        y1 = (x1.view(n, 8 * c) @ weights[0]).view(n, 4, c)
        y2 = (x2.view(n, 4 * c) @ weights[1]).view(n, 2, c)
        a0, a1, a2 = WarpSplitGateActFn.apply(y0, y1, y2, stream)
        z0 = F.linear(a0.view(n, 3 * c), c2.fc_m0.weight, c2.fc_m0.bias).view(n, 3, c)
        z1 = (a1.view(n, 4 * c) @ weights[2]).view(n, 4, c)
        z2 = (a2.view(n, 2 * c) @ weights[3]).view(n, 2, c)
        return WarpSplitWignerInvScatterFn.apply(z0, z1, z2, edges[1], inv1, inv2, envelope, self.count, stream)

    def forward(self, positions, edges, mask, gradient, stream):
        with torch.enable_grad() if gradient else torch.no_grad():
            positions = positions.detach().requires_grad_(gradient)
            src, dst = edges
            vectors = positions[src] - positions[dst]
            if mask is not None:
                vectors = torch.where(mask[:, None] > .5, vectors, self.dummy_vector)
            distances = torch.linalg.vector_norm(vectors, dim=-1)
            w1, w2 = self.wigner(vectors)
            envelope = self.bb.envelope(distances / self.bb.cutoff)
            if mask is not None:
                envelope = envelope * mask
            inv1 = w1.transpose(1, 2) * envelope[:, None, None]
            inv2 = w2.transpose(1, 2) * envelope[:, None, None]
            message = positions.new_zeros((self.count, 9, self.channels))
            message[:, 0, :] = self.node
            edge_features = torch.cat((self.bb.distance_expansion(distances), self.source[src], self.target[dst]), dim=1)
            degree = self.bb.edge_degree_embedding
            radial = degree.rad_func(edge_features).reshape(-1, degree.m_0_num_coefficients, self.channels)
            message = WarpEdgeDegreeScatterFn.apply(message, radial, dst, inv1, inv2, envelope,
                                                     1. / float(degree.rescale_factor), stream)
            radials = self.derived.radial(edge_features)
            for block, weights, radial in zip(self.bb.blocks, self.derived.blocks, radials, strict=True):
                normalized = block.norm_1(message)
                normalized[:, 0, :] = normalized[:, 0, :] + self.system
                message = message + self._edgewise(block.edge_wise, weights, normalized, radial,
                                                   edges, w1, w2, inv1, inv2, envelope, stream)
                message = message + block.atom_wise(block.norm_2(message))
            atomic_energy = self.head.energy_block(self.bb.norm(message)[:, 0, :]).reshape(-1)
            if self.system_count == 1:
                energy = (atomic_energy.sum() * self.gate * self.rmsd + self.mean).reshape(1)
            else:
                system_energy = atomic_energy.new_zeros(self.system_count).index_add_(0, self.system_rows, atomic_energy)
                energy = system_energy * self.gate * self.rmsd + self.mean
            if not gradient:
                return energy, energy.new_empty(0)
            slope, = torch.autograd.grad(energy if self.system_count == 1 else energy.sum(), positions)
            return energy.detach(), -slope.detach()

    def eager(self, positions, edges, gradient, stream):
        warp_stream = wp.stream_from_torch(stream)
        with wp.ScopedStream(warp_stream, sync_enter=False, sync_exit=False):
            return self.forward(positions, edges, None, gradient, warp_stream)

    def can_replay(self, edges, gradient, stream):
        return self.graph is not None and self.graph[0:2] == (gradient, stream) and edges.shape[1] <= self.graph[4].numel()

    def replay(self, positions, edges):
        _, _, graph, target_positions, mask, target_edges, outputs = self.graph
        target_positions.copy_(positions, non_blocking=True)
        fill_edges(target_edges, mask, edges)
        graph.replay()
        return outputs, mask.numel()

    def capture(self, positions, edges, gradient, stream):
        if self.graph is not None:
            self.graph[1].synchronize()
            self.graph = None
        cap = edge_capacity(edges.shape[1])
        target_positions = positions.clone()
        mask = positions.new_empty(cap)
        target_edges = edges.new_empty((2, cap))
        fill_edges(target_edges, mask, edges)
        warp_stream = wp.stream_from_torch(stream)
        graph = torch.cuda.CUDAGraph()
        with wp.ScopedStream(warp_stream, sync_enter=False, sync_exit=False):
            for _ in range(3):
                self.forward(target_positions, target_edges, mask, gradient, warp_stream)
            stream.synchronize()
            graph.capture_begin()
            try:
                outputs = self.forward(target_positions, target_edges, mask, gradient, warp_stream)
            finally:
                graph.capture_end()
        self.graph = gradient, stream, graph, target_positions, mask, target_edges, outputs
        return self.replay(positions, edges)

    def close(self):
        if self.graph is not None:
            self.graph[1].synchronize()
            self.graph = None
