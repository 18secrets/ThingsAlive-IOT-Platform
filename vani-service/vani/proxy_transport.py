"""Proxied websocket transport for the Deepgram SDK.

Why this exists (Oct 29, 2026): the Deepgram SDK's generated agent
client connects with websockets' *legacy* client, which has no proxy
support at all. In this sandbox every egress route goes through an
HTTP CONNECT proxy and direct DNS is sinkholed, so the legacy client
connected straight to a plain-HTTP sinkhole and the TLS handshake
died with [SSL: WRONG_VERSION_NUMBER] — Vani's first real inbound
call connected on Twilio's side, then went silent.

The SDK's supported escape hatch is `transport_factory`
(AsyncDeepgramClient(..., transport_factory=...)), documented for
"proxied connections": the SDK calls factory(url, headers) and speaks
to the returned object via async send/recv/aiter/close. This factory
opens the connection with websockets' modern asyncio client, passing
the proxy explicitly (websockets >= 13 supports HTTP CONNECT proxies
for wss://, including proxy auth from the URL). The proxy is computed
per-URL from the standard env vars via vani.config.proxy_url_for —
on a normal network (no proxy env) it returns None and the transport
connects directly, exactly like the default client.

The SDK calls the factory SYNCHRONOUSLY, so the connection is opened
lazily on first send/recv. The factory is a module-level function:
install_transport() is process-global and only tolerates re-install
of the *same* factory object.
"""
from __future__ import annotations

import logging

from .config import proxy_url_for

log = logging.getLogger("vani.proxy_transport")


class ProxiedAsyncTransport:
    """deepgram AsyncTransport over websockets.asyncio.client."""

    def __init__(self, url: str, headers: dict):
        self._url = url
        self._headers = headers
        self._ws = None

    async def _ensure(self):
        if self._ws is None:
            from websockets.asyncio.client import connect

            proxy = proxy_url_for(self._url)
            self._ws = await connect(
                self._url,
                additional_headers=self._headers,
                proxy=proxy,  # None = direct; str = explicit CONNECT proxy
                # Deepgram's agent endpoint is slow to accept: measured
                # 3s–13s to the 101 on Oct 29, 2026 (agent spin-up on
                # their side), and >20s stalls killed the first fixed
                # attempts. 60s covers the observed variance.
                open_timeout=60,
            )
            log.info(
                "Deepgram websocket open (%s)",
                "via env proxy" if proxy else "direct",
            )
        return self._ws

    async def send(self, data) -> None:
        await (await self._ensure()).send(data)

    async def recv(self):
        return await (await self._ensure()).recv()

    def __aiter__(self):
        return self._aiter()

    async def _aiter(self):
        ws = await self._ensure()
        async for message in ws:
            yield message

    async def close(self) -> None:
        if self._ws is not None:
            try:
                await self._ws.close()
            finally:
                self._ws = None


def proxied_async_transport_factory(url: str, headers: dict) -> ProxiedAsyncTransport:
    """SDK transport_factory (stable module-level identity — see the
    module docstring on install_transport idempotency)."""
    return ProxiedAsyncTransport(url, headers)
