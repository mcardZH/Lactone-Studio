"""Prevent platform queries in frozen chemistry from blocking on Windows WMI."""

import sys

if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)
