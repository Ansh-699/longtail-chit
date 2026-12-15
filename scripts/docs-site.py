#!/usr/bin/env python3
"""The website's /docs page, built from docs/README.md.

  python3 scripts/docs-site.py --render [--puppeteer <config.json>]
      Writes each Mermaid block of docs/README.md to docs/diagrams/NN-name.mmd and renders it to
      NN-name.svg with mermaid-cli (npx, Chrome). Run it after changing a diagram.
  python3 scripts/docs-site.py <export directory>
      Writes <dir>/docs/index.html and copies the SVGs to <dir>/docs/diagrams/. Needs only python3 and
      its markdown module. Refuses when a block no longer matches its rendered .mmd file.

The deploy step runs the second form after the Expo export (deploy/cloudflare/README.md); the site Worker
serves /docs from it (deploy/cloudflare/site.mjs). No Mermaid or markdown library runs in the browser.
"""
import html, json, os, re, shutil, subprocess, sys, tempfile
from pathlib import Path

import markdown

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "docs" / "README.md"
DIAGRAMS = ROOT / "docs" / "diagrams"
REPO = "https://github.com/Ansh-699/longtail-chit/blob/main/"
FENCE = re.compile(r"^```mermaid\n(.*?)^```\n", re.M | re.S)
# The site's colours (mobile/src/lib/theme.ts). The SVGs are shown as images, so they carry a font every
# system has instead of the site's Outfit.
MERMAID = {
    "theme": "base",
    "htmlLabels": False,
    "flowchart": {"htmlLabels": False, "curve": "basis", "nodeSpacing": 30, "rankSpacing": 45, "wrappingWidth": 180},
    "sequence": {"wrap": True, "width": 140, "actorMargin": 36, "mirrorActors": False, "messageFontSize": 15, "actorFontSize": 15, "noteFontSize": 14},
    "themeVariables": {
        "fontFamily": "Arial, Helvetica, sans-serif", "fontSize": "15px",
        "background": "#FFFFFF", "primaryColor": "#EEE7FF", "primaryTextColor": "#241A43",
        "primaryBorderColor": "#693CE5", "lineColor": "#62597A", "secondaryColor": "#FFF3CF",
        "tertiaryColor": "#FBF9FF", "clusterBkg": "#FBF9FF", "clusterBorder": "#CDBFF0",
        "edgeLabelBackground": "#FFFFFF", "actorBkg": "#EEE7FF", "actorBorder": "#693CE5",
        "noteBkgColor": "#FFF3CF", "noteBorderColor": "#E5C55E", "labelBoxBkgColor": "#EEE7FF",
    },
}


def diagrams(text):
    """(file stem, source) of each Mermaid block, named after the heading above it."""
    out = []
    for i, m in enumerate(FENCE.finditer(text), 1):
        heading = re.findall(r"^#{2,3} (.+)$", text[: m.start()], re.M)[-1]
        out.append((f"{i:02d}-" + re.sub(r"[^a-z0-9]+", "-", heading.lower().replace("'", "")).strip("-"), m.group(1)))
    return out


def render(puppeteer):
    text = SOURCE.read_text()
    DIAGRAMS.mkdir(exist_ok=True)
    for old in DIAGRAMS.glob("*"):
        old.unlink()
    with tempfile.TemporaryDirectory() as tmp:
        config = Path(tmp) / "mermaid.json"
        config.write_text(json.dumps(MERMAID))
        for stem, src in diagrams(text):
            (DIAGRAMS / f"{stem}.mmd").write_text(src)
            cmd = ["npx", "-y", "@mermaid-js/mermaid-cli@11", "-i", str(DIAGRAMS / f"{stem}.mmd"),
                   "-o", str(DIAGRAMS / f"{stem}.svg"), "-c", str(config), "-b", "white", "-I", "d" + stem[:2]]
            if puppeteer:
                cmd[3:3] = ["-p", puppeteer]
            subprocess.run(cmd, check=True, env={**os.environ, "PUPPETEER_SKIP_DOWNLOAD": "1"})
            print("rendered", stem)


def link(match):
    """Rewrites a link to a file of the repository so it opens on GitHub."""
    href = match.group(1)
    if re.match(r"^(https?:|mailto:|#|/)", href):
        return match.group(0)
    path, _, anchor = href.partition("#")
    target = os.path.normpath(os.path.join("docs", path))
    return f'href="{REPO}{target}{"#" + anchor if anchor else ""}"'


def build(out):
    text = SOURCE.read_text()
    found = diagrams(text)
    for stem, src in found:
        mmd, svg = DIAGRAMS / f"{stem}.mmd", DIAGRAMS / f"{stem}.svg"
        if not svg.exists() or not mmd.exists() or mmd.read_text() != src:
            sys.exit(f"docs-site: {stem} changed in docs/README.md; run python3 scripts/docs-site.py --render")
    # The Contents list becomes the page's own table of contents.
    body = re.sub(r"^## Contents\n.*?(?=^## )", "", text, flags=re.M | re.S)
    names = iter(found)

    def figure(match):
        stem, src = next(names)
        kind = {"flowchart": "Flowchart", "sequenceDiagram": "Sequence diagram", "stateDiagram-v2": "State diagram"}[src.split()[0]]
        title = stem[3:].replace("-", " ")
        # Its own size, so a phone can show it at a readable scale and scroll it sideways.
        w, h = (round(float(v)) for v in re.search(r'viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"', (DIAGRAMS / f"{stem}.svg").read_text()).groups())
        return (f'\n<figure class="diagram"><a href="/docs/diagrams/{stem}.svg" aria-label="Open the {title} diagram full size">'
                f'<img src="/docs/diagrams/{stem}.svg" width="{w}" height="{h}" style="--w: {w}px" alt="{kind}: {html.escape(title)}. The same diagram is drawn from Mermaid source in docs/README.md." loading="lazy"></a>'
                f'<figcaption>{kind} · <a href="/docs/diagrams/{stem}.svg">open full size</a></figcaption></figure>\n\n')

    body = FENCE.sub(figure, body)
    md = markdown.Markdown(extensions=["tables", "fenced_code", "toc"], extension_configs={"toc": {"toc_depth": "2-3"}})
    content = md.convert(body)
    content = re.sub(r'href="([^"]+)"', link, content)
    content = re.sub(r"(<table>.*?</table>)", r'<div class="table">\1</div>', content, flags=re.S)
    content = content.replace("<h1", '<h1 class="title"', 1)
    toc = "".join(
        f'<li><a href="#{t["id"]}">{t["name"]}</a>'
        + ("<ul>" + "".join(f'<li><a href="#{c["id"]}">{c["name"]}</a></li>' for c in t["children"]) + "</ul>" if t["children"] else "")
        + "</li>"
        for t in [c for h in md.toc_tokens for c in (h["children"] if h["level"] == 1 else [h])]
    )
    dest = Path(out) / "docs"
    if dest.exists():
        shutil.rmtree(dest)
    (dest / "diagrams").mkdir(parents=True)
    for stem, _ in found:
        shutil.copy(DIAGRAMS / f"{stem}.svg", dest / "diagrams" / f"{stem}.svg")
    (dest / "index.html").write_text(PAGE.replace("{toc}", toc).replace("{content}", content))
    print(f"docs-site: {dest / 'index.html'}, {len(found)} diagrams")


PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chit docs · Solana devnet</title>
<meta name="description" content="How Chit works end to end: the app, the service, CoinGecko prices, the MagicBlock rollup and the Solana devnet program.">
<link rel="icon" href="/favicon.png">
<style>
@font-face { font-family: Outfit; font-weight: 100 900; font-display: swap; src: url('/outfit-5.3.1.woff2') format('woff2'); }
:root { color-scheme: light; --ink: #241A43; --paper: #FBF9FF; --line: #E5DEF3; --accent: #693CE5; --tint: #EEE7FF; --inkline: #534677; --lime: #FFDC79; --muted: #62597A; --card: #FFFFFF; }
* { box-sizing: border-box; }
html { scroll-padding-top: 16px; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 17px/1.6 Outfit, system-ui, sans-serif; overflow-wrap: break-word; }
a { color: var(--accent); }
a:focus-visible { outline: 3px solid #7241F5; outline-offset: 3px; border-radius: 4px; }
.band { background: var(--ink); color: var(--card); }
.bar { max-width: 1320px; margin: 0 auto; padding: 22px 48px; display: flex; align-items: center; justify-content: space-between; gap: 24px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 10px; color: var(--card); text-decoration: none; font-size: 22px; font-weight: 700; letter-spacing: -0.6px; }
.nav { display: flex; gap: 6px; flex-wrap: wrap; margin: 0; padding: 0; list-style: none; }
.nav a { display: block; padding: 8px 14px; border-radius: 999px; color: #EBE1FF; text-decoration: none; font-weight: 600; font-size: 15px; }
.nav a:hover { background: #2B2050; }
.nav a[aria-current="page"] { background: var(--lime); color: var(--ink); }
.lead { max-width: 1320px; margin: 0 auto; padding: 8px 48px 44px; }
.lead p { margin: 0; color: #C9BEE6; font-size: 15px; max-width: 640px; }
.layout { max-width: 1320px; margin: 0 auto; padding: 32px 48px 48px; display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 40px; align-items: start; }
.toc { position: sticky; top: 20px; max-height: calc(100vh - 40px); overflow: auto; font-size: 15px; line-height: 1.4; }
.toc h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0 0 10px; }
.toc ul { list-style: none; margin: 0; padding: 0; }
.toc li { margin: 0; }
.toc a { display: block; padding: 5px 10px; border-left: 2px solid var(--line); color: var(--ink); text-decoration: none; }
.toc a:hover { border-color: var(--accent); color: var(--accent); }
.toc ul ul a { padding-left: 22px; font-size: 14px; color: var(--muted); }
.toc details { display: none; }
main { min-width: 0; }
main h1.title { font-size: 44px; line-height: 1.1; letter-spacing: -1.4px; margin: 0 0 16px; }
main h2 { font-size: 28px; line-height: 1.2; letter-spacing: -0.8px; margin: 48px 0 14px; padding-top: 24px; border-top: 1px solid var(--line); }
main h3 { font-size: 21px; line-height: 1.3; letter-spacing: -0.4px; margin: 32px 0 10px; }
main p, main li { max-width: 72ch; }
main ul { padding-left: 22px; }
main li { margin: 6px 0; }
code { font: 0.86em/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--tint); color: var(--ink); padding: 1px 5px; border-radius: 6px; overflow-wrap: anywhere; }
pre { background: var(--ink); color: #F3EEFF; padding: 16px 18px; border-radius: 16px; overflow-x: auto; font-size: 14px; line-height: 1.55; }
pre code { background: none; color: inherit; padding: 0; overflow-wrap: normal; font-size: inherit; }
.table { overflow-x: auto; margin: 16px 0 20px; border: 1px solid var(--line); border-radius: 16px; background: var(--card); }
table { border-collapse: collapse; width: 100%; font-size: 15px; line-height: 1.45; }
th, td { text-align: left; vertical-align: top; padding: 10px 14px; border-top: 1px solid var(--line); }
thead th { border-top: 0; background: var(--tint); font-weight: 700; }
td[align="right"], th[align="right"] { text-align: right; font-variant-numeric: tabular-nums; }
figure.diagram { margin: 20px 0 28px; padding: 16px; background: var(--card); border: 1px solid var(--line); border-radius: 20px; }
figure.diagram > a { display: block; overflow-x: auto; }
figure.diagram img { display: block; max-width: 100%; height: auto; margin: 0 auto; }
figcaption { margin-top: 10px; font-size: 14px; color: var(--muted); }
footer { border-top: 1px solid var(--line); }
footer .bar { padding-top: 20px; padding-bottom: 28px; color: var(--muted); font-size: 14px; }
@media (max-width: 1023px) {
  .bar, .lead { padding-left: 18px; padding-right: 18px; }
  .lead { padding-bottom: 28px; }
  .layout { display: block; padding: 20px 18px 40px; }
  .toc { position: static; max-height: none; margin-bottom: 8px; }
  .toc h2, .toc ul.wide { display: none; }
  .toc details { display: block; background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 4px 12px; }
  .toc details summary { display: list-item; cursor: pointer; padding: 10px 2px; font-weight: 700; }
  .toc details ul { padding-bottom: 10px; }
  main h1.title { font-size: 34px; letter-spacing: -1px; }
  main h2 { font-size: 24px; margin-top: 36px; }
  figure.diagram { padding: 10px; }
  figure.diagram img { max-width: none; width: calc(var(--w) * 0.72); }
  .table table { min-width: 620px; }
  .table code { overflow-wrap: normal; }
}
</style>
</head>
<body>
<header class="band">
<div class="bar">
<a class="brand" href="/"><svg width="30" height="22" viewBox="0 0 30 22" aria-hidden="true"><circle cx="11" cy="11" r="9" stroke="#FFDC79" stroke-width="2" fill="none"/><circle cx="19" cy="11" r="9" stroke="#FFDC79" stroke-width="2" fill="none"/></svg>Chit</a>
<nav aria-label="Main"><ul class="nav">
<li><a href="/">Devnet now</a></li>
<li><a href="/tutorial">Tutorial</a></li>
<li><a href="/docs" aria-current="page">Docs</a></li>
<li><a href="https://github.com/Ansh-699/longtail-chit" rel="noreferrer">GitHub</a></li>
</ul></nav>
</div>
<div class="lead"><p>The whole system end to end: the Android app, the service, CoinGecko prices, the MagicBlock rollup and the program on Solana devnet. Test tokens only, with no value.</p></div>
</header>
<div class="layout">
<nav class="toc" aria-label="On this page"><h2>On this page</h2><ul class="wide">{toc}</ul><details><summary>Contents</summary><ul>{toc}</ul></details></nav>
<main>
{content}
</main>
</div>
<footer><div class="bar"><span>Chit on Solana devnet · test tokens with no value · built from <a href="https://github.com/Ansh-699/longtail-chit/blob/main/docs/README.md">docs/README.md</a></span><a href="https://www.coingecko.com/en/api" rel="noreferrer">Data by CoinGecko API</a></div></footer>
</body>
</html>
"""

if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["--render"]:
        render(args[2] if args[1:2] == ["--puppeteer"] else None)
    elif len(args) == 1:
        build(args[0])
    else:
        sys.exit(__doc__)
