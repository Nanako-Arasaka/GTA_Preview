"""Command-line entry point for the generated chase view."""

import argparse
import asyncio
import json
import subprocess
from pathlib import Path

from websockets.exceptions import WebSocketException

from .live import run_live
from .media import prepare_recam, replay, run_recam
from .stream import inspect_capture, record

DEFAULT_WS = "ws://127.0.0.1:9001"


def bounded(number_type, minimum, maximum):
    def parse(value):
        try:
            number = number_type(value)
        except ValueError as error:
            raise argparse.ArgumentTypeError("expected a number") from error
        if not minimum <= number <= maximum:
            raise argparse.ArgumentTypeError(f"expected a value between {minimum} and {maximum}")
        return number
    return parse


def options():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="action", required=True)
    capture = subs.add_parser("record", help="record original RGB frames, timestamps and poses")
    capture.add_argument("output", type=Path)
    capture.add_argument("--seconds", type=bounded(float, 0.1, 3600), default=12.0)
    capture.add_argument("--camera", action="append", default=[], help="camera ID, repeat to select several")

    inspect = subs.add_parser("inspect", help="report frame gaps and optional reference-camera alignment")
    inspect.add_argument("recording", type=Path)
    inspect.add_argument("--reference-camera")
    inspect.add_argument("--tolerance-ms", type=bounded(int, 0, 1000), default=35)

    prepare = subs.add_parser("prepare-recam", help="prepare 81 captured frames for the upstream model")
    prepare.add_argument("recording", type=Path)
    prepare.add_argument("output", type=Path)
    prepare.add_argument("--camera", default="cam_front_rgbd")
    prepare.add_argument("--start-frame", type=bounded(int, 0, 1_000_000), default=0)
    prepare.add_argument("--caption", required=True, help="short text describing what is actually in the source footage")

    run = subs.add_parser("run-recam", help="run an installed CUDA ReCamMaster checkout on a prepared clip")
    run.add_argument("dataset", type=Path)
    run.add_argument("output", type=Path)
    run.add_argument("--root", type=Path, required=True, help="the upstream ReCamMaster checkout")
    run.add_argument("--python", required=True, help="the upstream runtime's Python executable")
    run.add_argument("--cam-type", type=bounded(int, 1, 10), default=7, help="stock camera preset")
    run.add_argument("--checkpoint", type=Path)

    play = subs.add_parser("replay", help="publish a local video as a labelled file replay")
    play.add_argument("video", type=Path)
    play.add_argument("--fps", type=bounded(float, 1, 30), default=10.0)
    play.add_argument("--loop", action="store_true")
    play.add_argument("--provider", default="video-file")

    live = subs.add_parser("live", help="adapt a persistent inference process to the camera stream")
    live.add_argument("--provider", required=True, help="short model identifier displayed in the UI")
    live.add_argument("--camera", action="append", default=[], help="camera ID, repeat to select several")
    live.add_argument("--history", type=bounded(int, 1, 8), default=4)
    live.add_argument("--history-ms", type=bounded(int, 0, 5000), default=900)
    live.add_argument("--skew-ms", type=bounded(int, 0, 1000), default=100)
    live.add_argument("--max-age-ms", type=bounded(int, 50, 30_000), default=1500)
    live.add_argument("--hz", type=bounded(float, 0.1, 30), default=8.0)
    live.add_argument("--model-timeout", type=bounded(float, 0.1, 3600), default=90.0)
    live.add_argument("--distance", type=bounded(float, 0.2, 15), default=2.4)
    live.add_argument("--height", type=bounded(float, 0.2, 10), default=1.28)
    live.add_argument("--fov", type=bounded(float, 10, 150), default=65.0)
    live.add_argument("command", nargs=argparse.REMAINDER, help="local provider command, after --")
    for sub in (capture, play, live):
        sub.add_argument("--ws", default=DEFAULT_WS, help="WebSocket base URL, without a route")

    args = parser.parse_args()
    if args.action == "live":
        if args.command and args.command[0] == "--":
            args.command = args.command[1:]
        if not args.command:
            parser.error("live requires a provider command after --")
    return parser, args


def main():
    parser, args = options()
    try:
        if args.action == "record":
            asyncio.run(record(args.ws, args.output.resolve(), args.seconds, args.camera))
        elif args.action == "inspect":
            print(json.dumps(inspect_capture(args.recording, args.reference_camera, args.tolerance_ms), indent=2))
        elif args.action == "prepare-recam":
            prepare_recam(args.recording.resolve(), args.output.resolve(), camera=args.camera,
                          start_frame=args.start_frame, caption=args.caption)
        elif args.action == "run-recam":
            run_recam(args.root.resolve(), args.python, args.dataset.resolve(), args.output.resolve(),
                      args.cam_type, args.checkpoint and args.checkpoint.resolve())
        elif args.action == "replay":
            asyncio.run(replay(args.ws, args.video.resolve(), fps=args.fps, loop=args.loop,
                               provider_name=args.provider))
        elif args.action == "live":
            asyncio.run(run_live(args))
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (OSError, ValueError, KeyError,
            subprocess.CalledProcessError, WebSocketException) as error:
        parser.exit(1, f"chase: {error}\n")


if __name__ == "__main__":
    main()
