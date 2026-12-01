from contextlib import nullcontext
from unittest.mock import Mock, patch

from scripts.run_all import readiness


def test_health_poll_recovers_from_one_read_timeout(tmp_path):
    log = tmp_path / "sut.log"
    log.write_text("PORT=8123\n", encoding="utf-8")
    process = Mock()
    process.poll.return_value = None
    with patch("scripts.run_all.build_opener") as build:
        opener = build.return_value
        opener.open.side_effect = [TimeoutError, nullcontext(Mock(status=200))]
        assert readiness(process, log) == "http://127.0.0.1:8123"
        assert opener.open.call_count == 2
