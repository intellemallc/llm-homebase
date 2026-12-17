"""Start the GLM host: the control page, the API gateway and (if set up) the model."""

import threading
import webbrowser

import uvicorn

from host import config


def main() -> None:
    cfg = config.load()
    url = f"http://127.0.0.1:{cfg['panel_port']}"
    print()
    print("  GLM host is starting")
    print(f"  Control page : {url}   (opens only on this PC)")
    print(f"  API base URL : {url}/v1")
    print(f"  API key      : {cfg['api_key']}")
    print(f"  Public access: ngrok http {cfg['panel_port']}")
    print("  Stop         : press Ctrl+C in this window")
    print()
    if cfg.get("open_browser"):
        threading.Timer(2.5, webbrowser.open, args=(url,)).start()
    uvicorn.run("host.main:app", host=cfg["host"], port=cfg["panel_port"],
                log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
