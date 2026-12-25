// Run inside a second Xvfb so actual French key presses reach the client
// browser, independently of the XTEST keyboard on the streaming host.
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");

(async () => {
  assert(process.env.DISPLAY && process.env.CLIENT_TEST === process.env.DISPLAY);
  assert(!process.env.DISPLAY.startsWith(":0") && process.env.DISPLAY !== process.env.XSHARE_TEST);
  execFileSync("setxkbmap", ["-layout", "fr"]);
  const browser = await chromium.launch({executablePath: process.env.CHROME || "/usr/bin/google-chrome",
    headless:false, chromiumSandbox:true, args:["--ozone-platform=x11"]});
  try {
    const page = await browser.newPage({viewport:{width:1250,height:800}});
    page.setDefaultTimeout(7500);
    page.on("pageerror", err => console.error("Page error", err));
    await page.goto(process.env.XSHARE_URL);
    await page.locator("#grid .tile").filter({hasText:"Layout check"}).click();
    await page.waitForSelector("#screen");
    await page.click("#control");
    await page.bringToFront();
    await page.waitForFunction(() => document.hasFocus() && document.activeElement.id === "client-text");
    await page.waitForTimeout(300);
    execFileSync("python3", ["tests/french-keys.py"]);
    await page.waitForTimeout(600);
    assert(await page.isHidden("#notice"), await page.textContent("#notice"));
    await page.click("#back-btn");
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
