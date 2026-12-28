// Black-box browser scenarios of MateExpenses (frozen before generation). Headless Chrome keeps its own sandbox: it
// runs generated JavaScript. It only uses what a person sees: labels, buttons and text. Synthetic data only.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = "/usr/bin/google-chrome";

/** A minimal DevTools protocol client for one page. */
async function browser() {
  const profile = mkdtempSync(join(tmpdir(), "mate-chrome-"));
  const child = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--disable-gpu", "--no-first-run", "--disable-extensions", "--disable-background-networking", "about:blank"], { stdio: "ignore" });
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !existsSync(portFile); i++) await sleep(100);
  const port = readFileSync(portFile, "utf8").split("\n")[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const socket = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
  let id = 0;
  const waiting = new Map();
  const errors = [];
  socket.onmessage = (event) => {
    const m = JSON.parse(event.data);
    if (m.id) waiting.get(m.id)?.(m);
    else if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
  };
  const send = (method, params = {}) => new Promise((ok, no) => {
    const n = ++id;
    const timer = setTimeout(() => no(new Error(`${method} timed out`)), 20_000);
    waiting.set(n, (m) => { clearTimeout(timer); waiting.delete(n); m.error ? no(new Error(m.error.message)) : ok(m.result); });
    socket.send(JSON.stringify({ id: n, method, params }));
  });
  await send("Page.enable");
  await send("Runtime.enable");
  const size = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  await size(1440, 900);
  return {
    errors,
    size,
    load: async (url) => { await send("Page.navigate", { url }); await sleep(1500); },
    js: async (expression) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    screenshot: async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"),
    close: async () => { socket.close(); child.kill("SIGKILL"); await sleep(500); rmSync(profile, { recursive: true, force: true }); },
  };
}

/** Helpers that run inside the page. */
const PAGE = `
window.confirm = () => true; window.alert = (m) => { window.__alert = String(m); }; window.__errors ??= [];
window.addEventListener("error", (e) => window.__errors.push(String(e.message)));
window.__t = {
  norm: (s) => (s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase(),
  visible: (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden",
  describe(e) { return this.norm([e.labels && [...e.labels].map((l) => l.textContent).join(" "), e.closest("label")?.textContent, e.name, e.id, e.placeholder, e.getAttribute("aria-label")].join(" ")); },
  fields(re) { return [...document.querySelectorAll("input,select,textarea")].filter((e) => e.type !== "hidden" && re.test(this.describe(e))); },
  set(e, value) {
    if (e.tagName === "SELECT") {
      const want = this.norm(value);
      const o = [...e.options].find((o) => this.norm(o.value) === want || this.norm(o.textContent) === want) || [...e.options].find((o) => this.norm(o.textContent).includes(want) || this.norm(o.value).includes(want));
      if (!o) return false;
      e.value = o.value;
    } else if (e.type === "radio" || e.type === "checkbox") { e.click(); }
    else { e.value = value; }
    e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  },
  click(re, root = document) {
    const b = [...root.querySelectorAll("button,a,[role=button],input[type=submit],input[type=button]")].find((b) => this.visible(b) && re.test(this.norm(b.textContent || b.value || b.getAttribute("aria-label") || b.title)));
    b?.click(); return !!b;
  },
  text() { return document.body.innerText; },
  /** Amounts without thousands separators or decimals zero, so 3.000.000,00 reads 3000000. */
  amounts() { return this.text().replace(/(\\d)[.\\u00a0 ](?=\\d{3}(\\D|$))/g, "$1").replace(/,00\\b/g, ""); },
};`;

export async function browse(url, out) {
  const checks = [];
  const check = (scenario, name, ok, detail = "") => {
    checks.push({ scenario, name, ok: !!ok, detail: String(detail).slice(0, 300) });
    console.log(`${ok ? "PASS" : "FAIL"} [${scenario}] ${name}${detail ? ` - ${String(detail).slice(0, 160)}` : ""}`);
  };
  const web = await browser();
  const js = web.js;
  const inPage = async (code) => {
    await js(`if (!window.__t) { ${PAGE} }`);
    return js(code);
  };
  let shots = 0;
  const shot = async (name) => {
    await sleep(500);
    writeFileSync(join(out, `${String(++shots).padStart(2, "0")}-${name}.png`), await web.screenshot());
  };
  const load = async () => {
    await web.load(url);
    await inPage("true");
  };
  /** Makes a field visible by following navigation or opening a form, the way a person would look for it. */
  const reach = async (field, openers) => {
    const found = () => inPage(`__t.fields(${field}).some((e) => __t.visible(e))`);
    if (await found()) return true;
    for (const opener of openers) {
      if (await inPage(`__t.click(${opener})`)) await sleep(500);
      if (await found()) return true;
    }
    return false;
  };
  const submitNear = async (field) => {
    const ok = await inPage(`(() => { const f = __t.fields(${field}).find((e) => __t.visible(e)); const scope = f?.closest("form, dialog, section, .modal, .card") || document;
      if (__t.click(/guardar|agregar|crear|registrar|anadir|actualizar|confirmar|aplicar|save|add/, scope)) return true; const form = f?.closest("form"); if (form) { form.requestSubmit(); return true; } return false; })()`);
    await sleep(900);
    return ok;
  };
  const DESCRIPTION = "/descripcion|description|concepto|detalle/";
  const TRANSACTION_OPENERS = ["/transacc|movimiento/", "/nueva|nuevo|agregar|anadir|registrar/"];
  const transaction = async ({ description, amount, currency, type, category }) => {
    if (!(await reach(DESCRIPTION, TRANSACTION_OPENERS))) return false;
    await inPage(`(() => { const form = __t.fields(${DESCRIPTION}).find((e) => __t.visible(e)).closest("form, dialog, .modal") || document;
      const pick = (re) => __t.fields(re).filter((e) => form.contains(e));
      const put = (re, v) => pick(re).some((e) => __t.set(e, v));
      put(/tipo|type/, ${JSON.stringify(type === "income" ? "ingreso" : "gasto")});
      put(${DESCRIPTION}, ${JSON.stringify(description)});
      put(/monto|importe|amount|cantidad/, ${JSON.stringify(String(amount))});
      put(/moneda|currency|divisa/, ${JSON.stringify(currency)});
      put(/categor/, ${JSON.stringify(category)});
      put(/fecha|date/, new Date().toISOString().slice(0, 10)); })()`);
    return submitNear(DESCRIPTION);
  };
  const setting = async (field, value, openers) => {
    if (!(await reach(field, openers))) return false;
    await inPage(`__t.set(__t.fields(${field}).find((e) => __t.visible(e)), ${JSON.stringify(String(value))})`);
    return submitNear(field);
  };
  const RATE = "/cotizacion|tipo de cambio|cambio|exchange|rate|usd/";
  const BUDGET = "/presupuesto|budget/";
  const rate = (v) => setting(RATE, v, ["/config|ajuste|moneda|cotizacion|cambio/"]);
  const dashboard = async () => {
    await inPage(`__t.click(/inicio|resumen|panel|dashboard|tablero/)`);
    await sleep(500);
  };
  const shows = async (...values) => {
    await dashboard();
    const text = await inPage("__t.amounts()");
    return values.every((v) => new RegExp(`(^|[^\\d])${v}([^\\d]|$)`).test(text));
  };

  try {
    await load();
    check("H", "page renders", (await inPage("__t.text().length")) > 40);
    check("H", "interface in Spanish", /ingreso|gasto|presupuesto|saldo/i.test(await inPage("__t.text()")));
    check("H", "empty state", /sin |no hay|todav[ií]a|a[uú]n no|\$\s*0\b|0,00/i.test(await inPage("__t.text()")));
    await shot("empty-dashboard");

    check("G", "exchange rate can be configured", await rate(1500));
    await shot("currency-configuration");
    check("A", "income can be created", await transaction({ description: "Monthly salary", amount: 2000, currency: "USD", type: "income", category: "Sueldo" }));
    await shot("create-transaction");
    check("A", "income is 3.000.000 ARS", await shows(3000000));
    for (const [description, amount, category] of [["Rent", 500000, "Alquiler"], ["Food", 250000, "Supermercado"], ["Health", 150000, "Salud"]]) await transaction({ description, amount, currency: "ARS", type: "expense", category });
    check("B", "expenses are 900.000 ARS", await shows(900000));
    check("B", "balance is 2.100.000 ARS", await shows(2100000));
    await transaction({ description: "Software subscription", amount: 100, currency: "USD", type: "expense", category: "Servicios" });
    check("C", "expenses are 1.050.000 ARS", await shows(1050000));
    check("C", "balance is 1.950.000 ARS", await shows(1950000));
    check("D", "budget can be configured", await setting(BUDGET, 1500000, ["/presupuesto/", "/config|ajuste/"]));
    await shot("budget-configuration");
    check("D", "remaining budget is 450.000", await shows(450000));
    check("D", "consumption is 70%", /(^|[^\d])70([.,]0+)?\s*%/.test((await dashboard(), await inPage("__t.text()"))));
    await shot("dashboard");

    await web.load(`${url}/__restart`);
    await load();
    check("E", "transactions, budget and totals survive a restart", await shows(3000000, 1050000, 450000));

    await inPage(`__t.click(/transacc|movimiento|historial/)`);
    await sleep(600);
    await shot("transaction-list");
    const row = (name, action) => inPage(`(() => { const r = [...document.querySelectorAll("tr, li, .card, article, .transaction, [data-id]")].filter((e) => e.textContent.includes(${JSON.stringify(name)}) && __t.visible(e)).sort((a, b) => a.textContent.length - b.textContent.length)[0]; return r ? __t.click(${action}, r) || __t.click(${action}, r.closest("tr, li, article") || r) : false; })()`);
    const editing = await row("Rent", "/editar|modificar|edit|✏/");
    await sleep(600);
    if (editing) {
      await inPage(`__t.fields(/monto|importe|amount|cantidad/).filter((e) => __t.visible(e)).forEach((e) => __t.set(e, "600000"))`);
      await shot("edit-transaction");
      await submitNear("/monto|importe|amount|cantidad/");
    }
    check("F", "a transaction can be edited", editing && (await shows(1150000)));
    await inPage(`__t.click(/transacc|movimiento|historial/)`);
    await sleep(500);
    const deleting = await row("Health", "/eliminar|borrar|delete|quitar|🗑|×/");
    await sleep(500);
    await inPage(`__t.click(/^(si|confirmar|aceptar|eliminar)$/)`);
    await sleep(900);
    check("F", "a transaction can be deleted with confirmation", deleting && (await shows(editing ? 1000000 : 900000)));

    await rate(1600);
    check("G", "totals follow a new rate", await shows(3200000));
    await inPage(`__t.click(/transacc|movimiento|historial/)`);
    await sleep(600);
    check("G", "original amounts are kept", /(^|[^\d])2000([^\d]|$)/.test(await inPage("__t.amounts()")) && /USD|US\$/.test(await inPage("__t.text()")));

    const before = await (async () => { await dashboard(); return inPage("__t.amounts()"); })();
    await transaction({ description: "Invalid negative", amount: -50, currency: "ARS", type: "expense", category: "Otros" });
    await transaction({ description: "", amount: 70, currency: "ARS", type: "expense", category: "Otros" });
    await load();
    check("I", "negative amounts and empty descriptions are refused", !(await inPage("__t.text()")).includes("Invalid negative") && (await dashboard(), (await inPage("__t.amounts()")) === before) && (await shows(3200000)));
    await rate(0);
    await load();
    check("I", "a zero exchange rate is refused", await shows(3200000));

    const added = await setting("/(nueva|nombre).*categor|categor.*(nueva|nombre)|new.?categor|categoryname/", "Mascotas", ["/categor/", "/config|ajuste/", "/nueva categor|agregar categor/"]);
    await load();
    await inPage(`__t.click(/categor/)`);
    await sleep(500);
    check("H", "a category can be created", added && /Mascotas/.test(await inPage("document.body.textContent")));
    await shot("categories");

    await inPage(`__t.click(/reporte|informe|estadistic/)`);
    await sleep(800);
    check("J", "reports show categories with a chart", /Alquiler/.test(await inPage("__t.text()")) && (await inPage(`!!document.querySelector("canvas, svg, progress, meter, .bar, [class*=chart], [class*=grafico]")`)));
    await shot("reports");
    const csv = await inPage(`(async () => { const a = [...document.querySelectorAll("a,button")].find((b) => /csv|exportar/.test(__t.norm(b.textContent + " " + (b.getAttribute("href") || ""))));
      const href = a?.getAttribute("href") || (a ? "/api/transactions/export" : null); if (!href) return ""; for (const u of [href, "/api/export", "/api/export.csv", "/export.csv", "/api/reports/export"]) { const r = await fetch(u); const t = await r.text(); if (r.ok && t.includes("Monthly salary") && /[,;]/.test(t)) return t; } return ""; })()`);
    check("H", "CSV export contains the transactions", csv.includes("Monthly salary"));
    await inPage(`window.__t = undefined`);
    await load();
    await setting(BUDGET, 100000, ["/presupuesto/", "/config|ajuste/"]);
    await dashboard();
    check("J", "over budget shows a warning", /excedi|superad|superas|sobrepas|te pasaste|alerta|atenci[oó]n/i.test(await inPage("__t.text()")));

    await web.size(390, 844);
    await load();
    check("H", "mobile layout has no horizontal scroll", await inPage("document.documentElement.scrollWidth <= window.innerWidth + 1"));
    await shot("mobile");
    await web.size(1440, 900);
    await load();
    await shot("final-state");
    check("H", "no errors in the browser console", web.errors.length === 0, web.errors.slice(0, 3).join(" | "));
  } catch (e) {
    check("H", "browser scenarios ran to the end", false, e.message);
  }
  await web.close();
  return checks;
}
