"""Test deploy outputs in a temporary directory without host or cloud changes."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

script = Path(__file__).resolve().parents[1] / "ops/deploy.py"
spec = importlib.util.spec_from_file_location("link_deploy", script)
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)


class DeployTests(unittest.TestCase):
    def test_default_route_fallback(self):
        with (
            patch.object(d, "local_addr", side_effect=lambda ip: ip == "192.0.2.3"),
            patch.object(d, "metadata", return_value=""),
            patch.object(d, "route_ip", return_value="192.0.2.3"),
        ):
            self.assertEqual(d.discover("1.1.1.1", "1.1.1.1")[1], "192.0.2.3")

    def test_same_host_and_edge(self):
        with (
            tempfile.TemporaryDirectory() as t,
            patch.object(d, "STATE", Path(t)),
            patch.object(d.os, "chown"),
        ):
            state = Path(t)
            d.prepare("192.0.2.8", "192.0.2.9", "", "")
            keys = (state / "keys.json").read_bytes()
            for root in ("", "/var/www/verification"):
                d.prepare("192.0.2.8", "192.0.2.9", "audio.example.com", root)
                services = json.loads((state / "compose.json").read_text())["services"]
                self.assertEqual(set(services), {"signal", "turn", "renew"})
                for svc in services.values():
                    self.assertEqual(svc["network_mode"], "host")
                    self.assertNotIn("ports", svc)
                self.assertEqual(services["turn"]["cap_add"], ["NET_BIND_SERVICE"])
                self.assertEqual(services["turn"]["cap_drop"], ["ALL"])
                self.assertNotIn("cap_add", services["signal"])
                self.assertEqual(len(services["renew"]["volumes"]), 4 if root else 3)
                if os.getenv("COMPOSE_BIN"):
                    args = [
                        os.environ["COMPOSE_BIN"],
                        "-p",
                        "voxgleam-auto",
                        "-f",
                        str(state / "compose.json"),
                        "config",
                    ]
                    subprocess.run(args + ["-q"], check=True)
                    self.assertFalse(subprocess.check_output(args + ["--networks"]).strip())
            self.assertEqual(keys, (state / "keys.json").read_bytes())
            self.assertIn("external-ip=192.0.2.8/192.0.2.9", (state / "turn.conf").read_text())
            self.assertIn("https://audio.example.com", (state / "link.env").read_text())
            with zipfile.ZipFile(state / "edgeone.zip") as z:
                self.assertEqual(set(z.namelist()), set(d.PUBLIC) | {"config.js"})
                self.assertIn(b"wss://192.0.2.8:8787/signal", z.read("config.js"))
                for name in z.namelist():
                    for value in json.loads(keys).values():
                        self.assertNotIn(value.encode(), z.read(name))

    def test_no_arbitrary_webroot_or_origin(self):
        with self.assertRaises(ValueError):
            d.web_directory("/")
        with self.assertRaises(SystemExit):
            d.clean_domain("https://user@audio.example.com/private")
        self.assertEqual(d.clean_domain("https://audio.example.com/"), "audio.example.com")


if __name__ == "__main__":
    unittest.main()
