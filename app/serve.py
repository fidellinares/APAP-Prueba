import argparse
import socket
import sys
from threading import Barrier, Thread

import uvicorn

from app.main import create_app


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--qa-coordinated-pair", action="store_true")
    parser.add_argument("--stop-on-stdin-eof", action="store_true")
    args = parser.parse_args()
    if (args.qa_coordinated_pair or args.stop_on_stdin_eof) and (args.host != "127.0.0.1" or args.port != 0):
        parser.error("QA process controls are only for ephemeral loopback instances")
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind((args.host, args.port))
        print(f"PORT={listener.getsockname()[1]}", flush=True)
        config = uvicorn.Config(
            create_app(Barrier(2) if args.qa_coordinated_pair else None),
            host=args.host, log_level="warning", access_log=False,
        )
        server = uvicorn.Server(config)
        if args.stop_on_stdin_eof:
            def stop_on_eof():
                sys.stdin.buffer.read()
                server.should_exit = True

            Thread(target=stop_on_eof, daemon=True).start()
        server.run(sockets=[listener])


if __name__ == "__main__":
    main()
