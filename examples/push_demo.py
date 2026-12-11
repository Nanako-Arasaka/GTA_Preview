#!/usr/bin/env python3
"""An algorithm-shaped WebSocket producer. Coordinates: metres, FLU, xyzw."""
import argparse
import asyncio
import json
import math
import time

from websockets.asyncio.client import connect


async def run(url: str, hz: float, duration: float) -> None:
    async with connect(url, max_size=8 * 1024 * 1024) as ws:
        start = time.monotonic()
        first = True
        frame = 0
        while duration <= 0 or time.monotonic() - start < duration:
            t = time.monotonic() - start
            angle = t * 0.3
            yaw = angle + math.pi / 2
            message = {
                "type": "update", "version": 1, "timestamp_ms": time.time_ns() // 1_000_000,
                "pose": {"position": [6 * math.cos(angle), 6 * math.sin(angle), 0.65],
                         "orientation": [0, 0, math.sin(yaw / 2), math.cos(yaw / 2)]},
                "status": {"speed_mps": 1.8, "battery_percent": 92,
                           "mode": "EXTERNAL · Python 算法示例", "joints": []},
                "markers": [{"kind": "target", "id": "goal", "position": [6, 0, 0.12],
                             "radius": 0.35, "color": [1, 0.7, 0.25]}],
            }
            if first:
                # Explicit replacement: remove geometry left by the previous source.
                message.update({"point_cloud": {"points": [], "colors": []},
                                "mesh": {"vertices": [], "indices": []},
                                "path": [[6 * math.cos(i * math.tau / 120),
                                          6 * math.sin(i * math.tau / 120), 0.04]
                                         for i in range(121)]})
                first = False
            await ws.send(json.dumps(message))
            reply = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
            if reply["type"] == "error":
                raise RuntimeError(reply["message"])
            frame += 1
            if frame % max(1, int(hz)) == 0:
                print(f"pushed {frame} frames; server seq={reply['seq']}")
            await asyncio.sleep(max(0, 1 / hz - (time.monotonic() - start - t)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="ws://127.0.0.1:9001/ingest")
    parser.add_argument("--hz", type=float, default=60)
    parser.add_argument("--duration", type=float, default=0, help="seconds, 0 = forever")
    args = parser.parse_args()
    if not math.isfinite(args.hz) or not 1 <= args.hz <= 1000:
        parser.error("--hz must be between 1 and 1000")
    try:
        asyncio.run(run(args.url, args.hz, args.duration))
    except KeyboardInterrupt:
        pass
