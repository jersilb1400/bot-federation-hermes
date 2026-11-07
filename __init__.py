"""Bot Federation for Hermes — agent entry point.

Hermes loads a directory plugin by importing this module and calling
``register(ctx)``. The tools live in :mod:`tools`; this shim only wires them
into the plugin context. The desktop page/chip and the FastAPI router are
discovered separately from ``desktop/plugin.js`` and
``dashboard/manifest.json``.
"""
from __future__ import annotations


def register(ctx) -> None:
    from .tools import register_tools

    register_tools(ctx)
