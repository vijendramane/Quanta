# Run and deploy Quanta (step by step, free)

This page takes you from a fresh computer to:

* **Part A** — Quanta running on your own computer (browser demo, Rust, Python)
* **Part B** — the browser demo live on the internet for free, with a public link
* **Part C** — Quanta inside your own website, Python app or Raspberry Pi

Everything here costs nothing. For API details see [GUIDE.md](GUIDE.md).

> **Running Quanta Cloud** (the server, console and sync for apps) is covered in the
> [self-hosting guide](../apps/website/src/docs/09-self-hosting.md): one `docker compose up` on any
> Linux server with HTTPS and backups. This page is about the embedded engine and the website.

> **What Quanta is (and is not).** Quanta is an *embedded* database: a library that runs inside your
> program or web page, like SQLite. There is no server to rent. "Deploying" means shipping the library
> with your app — for the browser that is just static files, which free hosts serve at no cost.

---

## Part A — Run it on your computer

### A1. Install the tools (once)

| tool | why | how |
|---|---|---|
| Git | download the code | <https://git-scm.com/downloads> |
| Rust | compile Quanta | <https://rustup.rs> (Windows: run `rustup-init.exe`, accept the defaults; it also asks to install the Visual Studio C++ build tools — say yes) |
| Python 3.9+ | local web server, Python package | <https://www.python.org/downloads/> (Windows: tick "Add python.exe to PATH") |

Open a **new** terminal afterwards (Windows: "Git Bash" is recommended, since the helper scripts are
bash scripts) and check:

```bash
git --version
cargo --version
python3 --version      # Windows: python --version
```

### A2. Download the project

```bash
git clone https://github.com/vijendramane/Quanta.git
cd Quanta
```

(Or unzip `Quanta.zip` and `cd` into the folder.)

### A3. Run the tests (optional, ~1 minute)

```bash
cargo test --release
```

Expected: every line ends with `test result: ok`.

### A4. Run the browser demo

The zip already contains the compiled WebAssembly in `web/pkg/`. A fresh `git clone` does not, so build it
once:

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked     # takes a few minutes, once
./scripts/build-wasm.sh
```

Then start the local web server:

```bash
./scripts/serve.sh
```

Open **<http://localhost:8765>** in Chrome, Edge, Firefox or Safari. Press **Ctrl+C** in the terminal to
stop it.

* Windows without Git Bash: `cd web` then `python -m http.server 8765`.
* Double-clicking `index.html` does **not** work: browsers refuse to load WebAssembly from `file://`.

What to try: *Search* tab → **Load sample** → type a query → **Search**; add a category or year filter;
*Benchmark* tab → **Run benchmark**; *Storage* tab → **Save to browser**, reload the page, **Load**.

### A5. Run the Rust examples

```bash
cargo run --release --example quickstart              # creates quickstart.qdb, searches, filters, reopens
cargo run --release --example bench -- --n 20000      # speed and recall on your machine
```

### A6. Run the Python package

```bash
cd crates/quanta-python
python3 -m venv .venv
source .venv/bin/activate              # Windows (PowerShell): .venv\Scripts\Activate.ps1
                                       # Windows (Git Bash):   source .venv/Scripts/activate
pip install maturin numpy pytest
maturin develop --release              # compiles Quanta and installs it into the venv
pytest                                 # optional: 11 tests
python ../../examples/python_demo.py   # full demo
```

Every new terminal: `cd` into `crates/quanta-python` and run the `activate` line again before using
`import quanta`.

---

## Part B — Put the demo online for free

### Option 1 (recommended): GitHub Pages — automatic

The repository already contains `.github/workflows/pages.yml`, which builds the WebAssembly and publishes
the product website (`apps/website`: pages, docs, live demo, and this engine demo at `/lab/`) on every
push to `main`. To point its "Sign in" and "Start free" buttons at your own Quanta Cloud server, add the
repository variables `CONSOLE_URL` and `API_URL` (Settings → Secrets and variables → Actions → Variables).

1. Open <https://github.com/vijendramane/Quanta> → **Settings** → **Pages** (left sidebar).
2. Under **Build and deployment → Source**, choose **GitHub Actions**. (Nothing else to fill in.)
3. Go to the **Actions** tab → **Website** → **Run workflow** → **Run workflow**
   (only needed the first time; later pushes deploy automatically).
4. Wait for the green tick (about 3–5 minutes; the first run compiles everything).
5. Your website is live at **<https://vijendramane.github.io/Quanta/>** (engine demo at `/Quanta/lab/`). The link is also shown under
   Settings → Pages and in the workflow run.

Put the link in the repository's **About** box (gear icon on the repo's home page → Website) so visitors
find it.

Notes: free for public repositories; HTTPS included; a custom domain can be added under Settings →
Pages. If the page shows "failed to load WebAssembly", check that the workflow run succeeded.

### Option 2: Netlify Drop — no account settings, drag and drop

1. Build locally (A4) so that `web/pkg/` exists.
2. Open <https://app.netlify.com/drop> and sign in with GitHub (free).
3. Drag the whole **`web`** folder onto the page.
4. You get a link like `https://random-name.netlify.app` within seconds. Rename it under
   *Site configuration → Change site name*.

To update, drag the folder again on the site's *Deploys* page.

### Option 3: Cloudflare Pages — upload

1. Build locally (A4).
2. <https://dash.cloudflare.com> → sign up (free) → **Workers & Pages** → **Create** → **Pages** →
   **Upload assets**.
3. Name the project, upload the **`web`** folder, **Deploy**. Link: `https://<name>.pages.dev`.

Any static host works (Vercel, Render static sites, Firebase Hosting, …): upload `web/` with `pkg/`
inside it. No server code, database service or environment variables are needed.

---

## Part C — Use Quanta in your own projects

### C1. In your own website (free, fully in the visitor's browser)

1. Build (A4) and copy `web/pkg/` into your site, for example as `my-site/quanta/`.
2. In your JavaScript (it must be an ES module: `<script type="module" src="main.js">`):

```js
import init, { Quanta, embedText } from "./quanta/quanta_wasm.js";
await init();

const db = new Quanta({ dim: 512 });
db.upsert("faq-1", embedText("How do I reset my password?", 512), { section: "account" });
db.upsert("faq-2", embedText("Where can I download my invoice?", 512), { section: "billing" });

const hits = db.search(embedText("forgot password", 512), 3);
console.log(hits);      // [{ id: "faq-1", distance: ..., metadata: {...} }, ...]
```

3. Deploy the site with any option from Part B.

For meaning-based (semantic) search, replace `embedText` with a real embedding model — for example
[transformers.js](https://huggingface.co/docs/transformers.js) running `all-MiniLM-L6-v2` (dim 384) in the
browser — and create the database with that dimension.

To keep data between visits, save `db.toBytes()` to IndexedDB and restore with `Quanta.fromBytes()`
(the `idb` / `idbRequest` helpers in `web/app.js` show how, in about 20 lines).

### C2. In a Python application

Build a wheel once and install it anywhere with the same OS and CPU type:

```bash
cd crates/quanta-python
maturin build --release                       # -> ../../target/wheels/quanta_vectordb-0.1.0-*.whl
pip install ../../target/wheels/quanta_vectordb-*.whl
```

```python
import quanta
db = quanta.Database("app.qdb", dim=384)       # file created next to your app
db.upsert("doc-1", vector, {"lang": "en"})
db.search(query, k=5, filter={"lang": "en"})
db.close()
```

To share the wheel, attach it to a GitHub Release: repository → **Releases** → **Draft a new
release** → tag `v0.1.0` → drag the `.whl` file in → **Publish**. Others then run
`pip install <link to the .whl>`. (Publishing to PyPI is also free: `maturin publish` with a PyPI
token, once you are ready to reserve the name.)

### C3. On a Raspberry Pi (or any Linux board)

On the Pi (64-bit Raspberry Pi OS recommended):

```bash
sudo apt update && sudo apt install -y git build-essential python3-venv
curl https://sh.rustup.rs -sSf | sh -s -- -y && source ~/.cargo/env
git clone https://github.com/vijendramane/Quanta.git && cd Quanta
cargo run --release --example bench -- --n 20000 --dim 128
```

The first build takes 5–15 minutes on a Pi 4/5. Then follow A6 for Python. Keep the `.qdb` file on the
SD card or an SSD; it survives reboots and power cuts (call `db.flush()` after important writes).

### C4. Run your app on a free server (optional)

If you want a small HTTP API around Quanta, wrap it in your favourite framework (FastAPI, Flask, Axum…)
and host it on a free tier such as a **Hugging Face Space** (Docker), **Render** free web service, or an
**Oracle Cloud Always Free** VM. Note that free tiers of Render and similar platforms have temporary disks
that are wiped on restart, so either rebuild the database at start-up, or use a VM with a persistent disk.
The browser route (Part B / C1) avoids servers altogether.

---

## Troubleshooting

| problem | fix |
|---|---|
| `cargo: command not found` | open a new terminal after installing Rust, or run `source ~/.cargo/env` |
| `./scripts/build-wasm.sh: Permission denied` | `chmod +x scripts/*.sh` |
| `wasm-bindgen: command not found` | run the `cargo install wasm-bindgen-cli --version 0.2.130 --locked` line |
| "it looks like the Rust project used to create this wasm file was linked against version …" | the `wasm-bindgen` CLI version differs from 0.2.130; reinstall with `--version 0.2.130 --force` |
| Demo page is blank or says "failed to load WebAssembly" | open it through `serve.sh` (not by double-clicking) and make sure `web/pkg/` exists |
| Port 8765 already in use | `./scripts/serve.sh 9000` and open <http://localhost:9000> |
| `maturin develop` says no virtualenv | activate the venv first (A6) |
| Windows: `link.exe not found` | install the "Desktop development with C++" workload from the Visual Studio Build Tools |
| GitHub Pages shows 404 | Settings → Pages → Source must be **GitHub Actions**, and the deploy workflow must have finished |
