const { chromium } = require("playwright");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];
function start(command, args=[]) {
  const proc = spawn(command, args, {stdio:["pipe","pipe","inherit"]});
  children.push(proc);
  return proc;
}
async function keyboardTest(page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xshare-keys-"));
  const output = path.join(dir, "typed");
  const term = start("xterm", ["-u8", "-T", "Layout check", "-e", "python3", "-c",
    "import sys\nfor line in sys.stdin:\n with open(sys.argv[1], 'a') as f: f.write(line)", output]);
  // Dispatch Chrome's AZERTY key/code pairs independently of the test runner's layout.
  const key = async (code, key, hold = false) => {
    await page.dispatchEvent("#screen", "keydown", {code, key});
    if (!hold) await page.dispatchEvent("#screen", "keyup", {code, key});
  };
  const submit = async expected => {
    await page.keyboard.press("Enter");
    for (let i=0; i<30; ++i) {
      if (fs.existsSync(output) && fs.readFileSync(output, "utf8").endsWith(expected + "\n")) return;
      await wait(50);
    }
    assert.fail("Expected " + expected + ", got " + (fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "no output"));
  };
  try {
    execFileSync("setxkbmap", ["-layout", "us"]);
    await wait(350);
    await page.click("#back-btn");
    await page.click("#window-tab");
    await page.locator("#grid .tile").filter({hasText: "Layout check"}).click();
    await page.waitForSelector("#screen");
    await page.click("#control");
    await wait(200);
    await key("KeyQ", "a");
    await key("KeyW", "z");
    await key("KeyA", "q");
    await key("KeyZ", "w");
    await key("ShiftLeft", "Shift", true);
    await key("KeyQ", "A");
    await key("Digit1", "1");
    await page.dispatchEvent("#screen", "keyup", {code: "ShiftLeft", key: "Shift"});
    await key("Digit1", "&");
    await key("Digit0", "@");
    await submit("azqwA1&@");
    await page.selectOption("#keyboard", "physical");
    await key("KeyQ", "a");
    await submit("q");
    await page.selectOption("#keyboard", "typed");
    execFileSync("setxkbmap", ["-layout", "fr"]);
    await wait(200);
    await key("KeyA", "a");
    await key("KeyZ", "z");
    await key("Digit1", "1");
    await key("Digit2", "é");
    await key("Digit2", "@");
    await submit("az1é@");
    console.log("xterm AZERTY, physical keys, and live US/French host layout change OK");
  } finally {
    execFileSync("setxkbmap", ["-layout", "us"]);
    term.kill();
    if (fs.existsSync(output)) fs.unlinkSync(output);
    fs.rmdirSync(dir);
  }
}
(async () => {
  let browser, page, hostBrowser;
  try {
    assert(process.env.DISPLAY && process.env.XSHARE_TEST === process.env.DISPLAY && !process.env.DISPLAY.startsWith(":0"));
    start("openbox");
    await wait(350);
    const fixture = start("python3", ["tests/fixture.py"]);
    const cmd = line => fixture.stdin.write(line + "\n");
    const gateway = start("./xshare", ["--port","18766", ...process.argv.slice(2)]);
    const url = await new Promise((resolve,reject) => {
      gateway.stdout.on("data", chunk => resolve(chunk.toString().match(/http:\/\/\S+/)[0]));
      gateway.once("exit", () => reject(new Error("Server failed")));
    });
    browser = await chromium.launch({executablePath: process.env.CHROME || "/usr/bin/google-chrome", headless:true, chromiumSandbox:true, args:["--disable-dev-shm-usage"]});
    page = await browser.newPage({viewport:{width:1250,height:800}});
    page.setDefaultTimeout(7500);
    page.on("pageerror", err => console.error("Page error", err));
    page.on("console", msg => { if (msg.type() === "error") console.error(msg.text()); });
    const shots = process.env.SHOTS;
    const shot = async name => {
      if (shots) await page.screenshot({path:shots + "/" + name + ".png"});
    };
    await page.goto(url.split("#")[0]);
    await page.waitForSelector("#login");
    await shot("login");
    await page.fill("#secret",url);
    await page.click(".primary");
    await page.waitForSelector("#grid img:not([hidden])");
    await wait(450);
    await shot("picker");
    await page.getByText("Violet canvas", {exact:true}).click();
    const color = rgb => page.waitForFunction(([r,g,b]) => {
      const c = document.getElementById("screen");
      const data = c.getContext("2d").getImageData(25,25,1,1).data;
      return !c.hidden && [r,g,b].every((v,i) => Math.abs(v-data[i]) < 22);
    }, rgb);
    await color([101,49,187]);
    cmd("paint");
    await color([241,187,19]);
    await wait(1100);
    console.log("Covered window changed color,",await page.textContent("#stats"));
    await shot("viewer");
    await page.click("#control");
    await wait(250);
    await page.click("#screen");
    await color([0,188,96]);
    await page.waitForSelector("#cursor");
    assert.equal(await page.locator("#screen").evaluate(el => getComputedStyle(el).cursor), "none");
    await page.keyboard.press("a");
    await color([16,128,240]);
    console.log("Click and key OK");
    cmd("resize");
    await page.waitForFunction(() => document.getElementById("screen").width === 642);
    await color([16,128,240]);
    cmd("minimize");
    await page.getByText("Show on desktop").first().waitFor();
    await page.click("#retry");
    await color([16,128,240]);
    console.log("Resize and restore OK");
    await page.selectOption("#quality","720");
    await color([16,128,240]);
    await page.click("#back-btn");
    await page.click("#monitor-tab");
    await page.waitForSelector("#grid img:not([hidden])");
    await page.click("#grid .tile");
    await page.waitForSelector("#screen");
    console.log("Display size",await page.evaluate(() => [document.getElementById("screen").width,document.getElementById("screen").height]));
    await page.click("#apps-btn");
    await page.waitForSelector("#app-list button");
    await shot("apps");
    await page.fill("#app-search", "coral");
    await page.locator("#app-list button").click();
    await color([221,83,83]);
    await page.click("#display-btn");
    await page.waitForSelector("#screen");
    await page.click("#control");
    await page.click("#apps-btn");
    await page.click("#pick-btn");
    await page.keyboard.press("Escape");
    assert(await page.locator("#pick-layer").isHidden());
    await page.click("#apps-btn");
    await page.click("#pick-btn");
    const bounds = await page.locator("#pick-layer").boundingBox();
    const x = bounds.x + bounds.width * .2;
    const y = bounds.y + bounds.height * .25;
    await page.mouse.move(x, y);
    await page.waitForSelector("#highlight");
    assert.equal(await page.textContent("#pick-bar span"), "Violet canvas");
    await shot("pick");
    await page.mouse.click(x, y);
    // Both windows overlap. A forwarded click would turn Violet green.
    await color([16,128,240]);
    assert.equal(await page.textContent("#current"), "Violet canvas");
    assert.equal(await page.textContent("#mode"), "View only");
    console.log("App list, display return and topmost window picking without input OK");
    cmd("close");
    await page.getByText("This window has closed.").waitFor();
    console.log("Source switch and close OK");
    await keyboardTest(page);
    // Use a clean, disposable Chrome profile on the Xvfb desktop as a real source.
    hostBrowser = await chromium.launch({executablePath: process.env.CHROME || "/usr/bin/google-chrome",
      headless:false, chromiumSandbox:true, args:["--ozone-platform=x11"]});
    const hostPage = await hostBrowser.newPage({viewport:{width:1080,height:720}});
    hostPage.setDefaultTimeout(5000);
    await hostPage.setContent('<title>Jade sample</title><body style="background:#00bf88"><input style="position:fixed;left:40%;top:40%;width:20%;height:20%;background:#00bf88">');
    await page.click("#back-btn");
    await page.locator("#grid .tile").filter({hasText: /chrome|chromium/i}).click();
    await page.waitForFunction(() => {
      const c = document.querySelector("canvas");
      const px = c.getContext("2d").getImageData(c.width/2, c.height/2, 1, 1).data;
      return !c.hidden && px[0] < 30 && px[1] > 160 && px[2] > 110;
    });
    await page.click("#control");
    await wait(300);
    await page.click("#screen");
    await page.keyboard.type("hello");
    await hostPage.waitForFunction(() => document.querySelector("input").value === "hello");
    console.log("Chrome to Chrome video and typing OK");
    // Change the X cursor without moving the mouse. Neither the graphic nor
    // the hotspot is part of the window pixmap or of a video frame.
    await hostPage.evaluate(() => {
      const bitmap = document.createElement("canvas");
      bitmap.width = 24;
      bitmap.height = 20;
      const g = bitmap.getContext("2d");
      g.fillStyle = "#ff0080";
      g.fillRect(0, 0, 16, 16);
      document.querySelector("input").style.cursor = "url(" + bitmap.toDataURL() + ") 5 7, auto";
    });
    await page.waitForFunction(() => {
      const c = document.getElementById("cursor");
      if (c.hidden || c.width !== 24 || c.height !== 20) return false;
      const pixel = c.getContext("2d").getImageData(6,6,1,1).data;
      return pixel[0] === 255 && pixel[1] === 0 && pixel[2] === 128 && pixel[3] === 255;
    });
    const hotspotDelta = await page.evaluate(() => {
      const bounds = document.getElementById("screen").getBoundingClientRect();
      const c = document.getElementById("cursor").getBoundingClientRect();
      return [c.x + c.width*5/24 - bounds.x - bounds.width/2,
              c.y + c.height*7/20 - bounds.y - bounds.height/2];
    });
    assert(hotspotDelta.every(n => Math.abs(n) < 3), "Hotspot misaligned " + hotspotDelta);
    await shot("cursor");
    await hostPage.evaluate(() => document.querySelector("input").style.cursor = "none");
    await page.waitForFunction(() => {
      const c = document.getElementById("cursor");
      return !c.hidden && !c.getContext("2d").getImageData(0,0,c.width,c.height).data.some(Boolean);
    });
    console.log("Custom cursor pixels, scaled hotspot, and hidden cursor OK");
    await hostPage.evaluate(() => {
      document.body.animate([{background:"#00bf88"}, {background:"#8463cf"}],
                            {duration:1000, direction:"alternate", iterations:Infinity});
    });
    await wait(2200);
    const stats = await page.textContent("#stats");
    console.log("Animated Chrome source", stats);
    assert(Number(stats.match(/(\d+) fps/)?.[1]) > 3);
    await page.click("#back-btn");
    await page.click("#leave");
    await page.waitForSelector("#login");
  } catch (e) { if (page) console.log(await page.locator("body").innerText()); throw e; } finally {
    if (hostBrowser) await hostBrowser.close();
    if (browser) await browser.close();
    for (const p of children.reverse()) p.kill();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
