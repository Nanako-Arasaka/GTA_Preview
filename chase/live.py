"""Clock-bounded stream adapter for a local persistent inference process."""

import asyncio
import json
import time
from contextlib import asynccontextmanager

from websockets.exceptions import ConnectionClosed

from .stream import MAX_JPEG_B64, Observations, image_fields, publish, socket, wire_json


async def discard_output(stdout):
    while await stdout.read(64 * 1024):
        pass


@asynccontextmanager
async def provider(command):
    process = await asyncio.create_subprocess_exec(
        *command, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        limit=MAX_JPEG_B64 + 4096,
    )
    try:
        yield process
    finally:
        process.stdin.close()
        drain = asyncio.create_task(discard_output(process.stdout))
        try:
            await asyncio.wait_for(process.wait(), 2)
        except TimeoutError:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await asyncio.wait_for(process.wait(), 2)
        finally:
            drain.cancel()
            await asyncio.gather(drain, return_exceptions=True)


async def inference(process, request, timeout_s, name):
    try:
        async with asyncio.timeout(timeout_s):
            process.stdin.write(wire_json(request).encode("ascii") + b"\n")
            await process.stdin.drain()
            line = await process.stdout.readline()
    except TimeoutError as error:
        raise ValueError(f"{name} did not respond within {timeout_s:g} seconds") from error
    if not line:
        raise ValueError(f"{name} closed its output during inference")
    try:
        reply = json.loads(line)
        if not isinstance(reply, dict) or reply.get("request_id") != request["request_id"]:
            raise ValueError("request_id does not match")
        image = reply["frame"]
        if image is None:
            return None
        return image_fields(name, "model", image["width"], image["height"], image["jpeg_b64"])
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError(f"{name} returned an invalid inference response: {error}") from error


async def read_observations(source, observations):
    async for line in source:
        observations.accept(json.loads(line))


async def pace_requests(process, receiver, ingest, observations, session, args, stats):
    newest = None
    next_request_at = 0.0
    while not receiver.done():
        now = time.monotonic()
        if now < next_request_at:
            await asyncio.sleep(next_request_at - now)
            continue
        window = observations.window(
            now=now, skew_ms=args.skew_ms, history_ms=args.history_ms, fresh_ms=args.max_age_ms,
        )
        # Give independently delivered frames of the same capture a short turn
        # to arrive. An absent camera never blocks an available one.
        if window is None or now - window.anchor.arrival < 0.015:
            await asyncio.sleep(0.02)
            continue
        key = (window.epoch, window.anchor.timestamp_ms)
        if newest and newest[0] == key[0] and newest[1] >= key[1]:
            await asyncio.sleep(0.02)
            continue
        newest = key
        next_request_at = now + 1.0 / args.hz
        stats["requested"] += 1
        request = {
            "version": 1, "request_id": stats["requested"], "session": session,
            "sensor_epoch": window.epoch, "capture_timestamp_ms": window.anchor.timestamp_ms,
            "scene_source": observations.scene_source,
            "target": {
                "position_flu_m": [-args.distance, 0.0, args.height],
                "look_at_flu_m": [0.6, 0.0, 0.0],
                "horizontal_fov_deg": args.fov,
            },
            "cameras": window.cameras,
            "missing_camera_ids": window.missing_camera_ids,
        }
        image = await inference(process, request, args.model_timeout, args.provider)
        if image is None:
            stats["declined"] += 1
            continue
        if (receiver.done() or observations.epoch != key[0]
                or (time.monotonic() - window.anchor.arrival) * 1000 > args.max_age_ms):
            stats["dropped"] += 1
            continue
        image.update(sensor_epoch=key[0], capture_timestamp_ms=key[1])
        accepted = await publish(ingest, image)
        stats["published" if accepted else "dropped"] += 1
    await receiver


async def run_live(args):
    stats = dict(requested=0, published=0, dropped=0, declined=0)
    session = 0
    try:
        async with provider(args.command) as process:
            async for source in socket(args.ws, "/stream"):
                session += 1
                observations = Observations(args.camera, args.history)
                receiver = asyncio.create_task(read_observations(source, observations))
                try:
                    async with socket(args.ws, "/ingest") as ingest:
                        await pace_requests(process, receiver, ingest, observations, session, args, stats)
                except ConnectionClosed:
                    pass  # A new socket starts a new provider session and input history.
                finally:
                    receiver.cancel()
                    await asyncio.gather(receiver, return_exceptions=True)
    finally:
        print(wire_json(stats), flush=True)
