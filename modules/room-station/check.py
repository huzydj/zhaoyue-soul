"""Offline checks using the same resources and parsers as the room processes."""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent


def voice():
    import assistant
    import sv_client
    import wake

    args = assistant.parse_options(['serve'])
    if args.supplement and not args.barge_in:
        print('supplement-disabled')
    # The remote client connects lazily on embedding. Never call it here.
    engine = wake.Engine(array_wake=args.array_wake, sv_socket=args.sv_socket)
    try:
        engine.kws.create_stream()
        wake.create_vad()
        template = args.template
        if template.is_file():
            dimension = sv_client.EMBED_DIM if args.sv_socket else engine.speaker.dim
            wake.load_profile(template, (dimension,))
    finally:
        engine.close()


def display():
    import run

    missing = run.missing_display_settings()
    if missing:
        print('missing-display:' + ','.join(missing))
        raise SystemExit(1)
    if run.RENDERER == 'cubism' and (not run.REFERENCES.get('Moc') or not run.REFERENCES.get('Textures')):
        raise ValueError('missing Cubism model or textures')
    # The display serves only this allowlist, including motions and expressions.
    for url, path in run.ASSETS.items():
        if url == '/room.webp' and not run.DISPLAY.get('backgroundPath'):
            continue
        if not path.is_file() or not path.stat().st_size:
            raise FileNotFoundError(path)


if __name__ == '__main__':
    name, = sys.argv[1:]
    check = {'voice': voice, 'display': display}[name]
    sys.path.insert(0, str(ROOT / name))
    try:
        check()
    except ModuleNotFoundError as exc:
        print('missing-module:' + str(exc.name))
        raise SystemExit(1)
