"""Registro de conectores; cada site implementa a mesma interface assíncrona."""

from collections.abc import Awaitable, Callable
from typing import Any

from app.connectors.agilizaobras import check_agilizaobras_once
from app.connectors.prevfogo import check_prevfogo_once

Connector = Callable[[dict[str, Any], dict[str, Any] | None, int, Any], Awaitable[dict[str, Any]]]

CONNECTORS: dict[str, Connector] = {
    "agilizaobras": check_agilizaobras_once,
    "prevfogo": check_prevfogo_once,
}
