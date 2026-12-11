"""Exercise the launcher and clip preparation without CUDA or model downloads."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from chase.edge_model import CODE_REVISION, PROJECT_ROOT, RECAM, RECAM_REVISION
from chase.media import ffmpeg, prepare_recam_video


class EdgeModelTest(unittest.TestCase):
    def test_dry_run_pins_model_without_creating_the_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache outside repo"
            result = subprocess.run([
                sys.executable, "-m", "chase.edge_model", "--dry-run", "--cache", str(cache),
                "--video", "raw clip.mp4", "--cam-type", "6",
            ], cwd=PROJECT_ROOT, capture_output=True, text=True, check=True)
            plan = json.loads(result.stdout)
            self.assertEqual(plan["code"]["revision"], CODE_REVISION)
            self.assertEqual(plan["weights"][RECAM], RECAM_REVISION)
            self.assertEqual(plan["camera_preset"], 6)
            self.assertEqual(plan["input"], "raw clip.mp4")
            self.assertFalse(cache.exists())

    def test_mp4_preparation_preserves_rate_and_rejects_short_clips(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            video = root / "raw clip.mp4"
            subprocess.run([
                ffmpeg(), "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                "testsrc2=size=96x54:rate=30", "-frames:v", "100", "-c:v", "libx264", str(video),
            ], check=True)
            options = {"fps": None, "caption": "A test image.", "scene_source": "test"}
            dataset = root / "dataset"
            prepare_recam_video(video, dataset, start=0.2, **options)
            meta = json.loads((dataset / "capture.json").read_text())
            self.assertEqual(meta["encoded_fps"], 30.0)
            self.assertEqual(meta["frames"], 81)
            self.assertTrue((dataset / "videos/source.mp4").is_file())
            short = root / "short"
            with self.assertRaisesRegex(ValueError, "need 81 frames"):
                prepare_recam_video(video, short, start=2.0, **options)
            self.assertFalse(short.exists())


if __name__ == "__main__":
    unittest.main()
