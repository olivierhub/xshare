const { chromium } = require("playwright");
const cursorTest = require("./cursor.cjs");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];
// Exceeds both the spare keycode pool and the 64-character message size.
const accents = "éèàçùâêîôûÉÈÀÇÙÂÊÎÔÛœŒëïüÿ".repeat(3);
function start(command, args=[]) {
  const proc = spawn(command, args, {stdio:["pipe","pipe","inherit"]});
  children.push(proc);
  return proc;
}
async function keyboardTest(page, url) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xshare-keys-"));
  const output = path.join(dir, "typed");
  const term = start("xterm", ["-u8", "-T", "Layout check", "-e", "python3", "-c",
    "import sys\nfor line in sys.stdin:\n with open(sys.argv[1], 'a') as f: f.write(line)", output]);
  let expected = "";
  const checkLine = async line => {
    expected += line + "\n";
    for (let i=0; i<90; ++i) {
      if (fs.existsSync(output) && fs.readFileSync(output, "utf8") === expected) return;
      await wait(50);
    }
    assert.equal(fs.existsSync(output) && fs.readFileSync(output, "utf8"), expected);
  };
  const submit = async line => {
    await page.keyboard.press("Enter");
    await checkLine(line);
    assert(await page.isHidden("#notice"), await page.textContent("#notice"));
  };
  const device = name => execFileSync("xinput", ["list", "--id-only", name], {encoding:"utf8"}).trim();
  const map = id => execFileSync("xkbcomp", ["-i", id, "-xkb", process.env.DISPLAY, "-"], {encoding:"utf8"});
  try {
    execFileSync("setxkbmap", ["-layout", "us"]);
    const real = device("Xvfb keyboard"), virtual = device("Virtual core XTEST keyboard");
    execFileSync("setxkbmap", ["-device", real, "-layout", "fr"]);
    const french = map(real), us = map(virtual);
    assert(french.includes("eacute") && !us.includes("eacute"));
    await wait(350);
    execFileSync("xvfb-run", ["-a", "-s", "-screen 0 1400x950x24 -noreset -nolisten tcp",
      "sh", "-c", 'CLIENT_TEST="$DISPLAY" node tests/client-keyboard.cjs'],
      {env:{...process.env, XSHARE_URL:url}, stdio:"inherit"});
    await checkLine("A2aéz^ê@€{[\\|]}~#");
    assert(map(real) === french, "Physical keyboard map changed");
    assert(map(virtual) === us, "Virtual keyboard map was not restored on disconnect");
    console.log("Linux Chrome AZERTY to xterm, dead keys, AltGr and split XKB maps OK");

    await page.click("#back-btn");
    await page.click("#window-tab");
    await page.locator("#grid .tile").filter({hasText: "Layout check"}).click();
    await page.waitForSelector("#screen");
    await page.click("#control");
    await wait(200);
    assert.equal(await page.evaluate(() => document.activeElement.id), "client-text");
    await page.keyboard.type("azqwA1&@");
    await page.keyboard.insertText("éèàçùÉé");
    await submit("azqwA1&@éèàçùÉé");
    // Windows-style AltGr can arrive as Ctrl + AltRight. Send the actual
    // browser event sequence and ensure no Ctrl shortcut leaks to xterm.
    await page.keyboard.down("ControlLeft");
    await page.keyboard.down("AltRight");
    for (const [code,key] of [["Digit0","@"],["KeyE","€"],["Digit4","{"]]) {
      for (const type of ["keydown","keyup"])
        await page.dispatchEvent("#client-text", type, {code,key,ctrlKey:true,altKey:true});
    }
    await page.keyboard.up("AltRight");
    await page.keyboard.up("ControlLeft");
    await page.keyboard.press("a");
    await submit("@€{a");
    await page.evaluate(() => {
      const field = document.activeElement;
      const compose = (type, data) => field.dispatchEvent(new CompositionEvent(type, {data}));
      const input = (data, isComposing) => field.dispatchEvent(new InputEvent("input",
        {data, isComposing, inputType:"insertCompositionText"}));
      compose("compositionstart", "");
      input("e", true);
      compose("compositionend", "e\u0302");
      input("e\u0302", false);
      compose("compositionstart", "");
      input("x", true);
      compose("compositionend", ""); // cancelled
    });
    await submit("ê");
    await page.keyboard.type("discard");
    await page.keyboard.press("Control+u");
    await page.keyboard.type("keep");
    await submit("keep");
    await page.keyboard.insertText(accents);
    await submit(accents);
    await page.selectOption("#keyboard", "physical");
    await page.dispatchEvent("#screen", "keydown", {code:"KeyQ", key:"a"});
    await page.dispatchEvent("#screen", "keyup", {code:"KeyQ", key:"a"});
    await submit("q");
    assert(map(real) === french && map(virtual) === us, "Maps changed after mode switch");
    await page.selectOption("#keyboard", "typed");
    execFileSync("setxkbmap", ["-layout", "fr"]);
    await wait(200);
    await page.keyboard.insertText("az1é@€^ê");
    await submit("az1é@€^ê");
    console.log("Windows-style AltGr, composition, shortcuts, physical keys and layout change OK");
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
    await cursorTest(browser, url.split("#")[0]);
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
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    const cdp = await page.context().newCDPSession(page);
    const manifest = await cdp.send("Page.getAppManifest");
    assert.deepEqual(manifest.errors, []);
    assert.equal(JSON.parse(manifest.data).start_url, "/");
    const {installabilityErrors} = await cdp.send("Page.getInstallabilityErrors");
    assert.deepEqual(installabilityErrors.filter(e => e.errorId !== "in-incognito"), []);
    assert(await page.isHidden("#signin"));
    assert(await page.isHidden("#switch-login"));
    await shot("login");
    await page.fill("#secret",url);
    await page.click("#pairing .primary");
    await page.waitForSelector("#grid img:not([hidden])");
    await wait(450);
    await shot("picker");
    const sizes = [];
    page.on("websocket", ws => ws.on("framesent", ({payload}) => {
      if (typeof payload === "string" && payload.startsWith('["resize",')) sizes.push(JSON.parse(payload));
    }));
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
    assert(await page.isHidden("#send-keys"));
    assert(await page.isHidden("#lock-keys"));
    assert(await page.isHidden("#hud"));
    await page.click("#hud-btn");
    await page.waitForSelector("#hud");
    assert.match(await page.textContent("#hud-rate"), /Mbps/);
    assert.match(await page.textContent("#hud-drops"), /^\d+$/);
    await shot("hud");
    await page.click("#fullscreen");
    await page.waitForFunction(() => !!document.fullscreenElement);
    assert(await page.isVisible("#hud"));
    await page.waitForSelector("#toolbar-tab");
    assert(await page.isHidden("#bar"));
    await page.click("#toolbar-tab");
    assert(await page.isVisible("#bar #hud-btn"));
    await page.click("#fullscreen");
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.click("#hud-btn");
    assert(await page.isHidden("#hud"));
    await page.click("#control");
    assert.equal(await page.locator("#info :is(button,input,select)").count(), 0);
    for (const id of ["resize","clipboard","sound","cursor-mode","keyboard","send-keys","hud-btn"])
      assert(await page.isVisible("#bar #" + id));
    await wait(250);
    await page.click("#screen");
    await color([0,188,96]);
    await page.waitForSelector("#cursor");
    assert.equal(await page.locator("#screen").evaluate(el => getComputedStyle(el).cursor), "none");
    await page.keyboard.press("a");
    await color([16,128,240]);
    console.log("Click and key OK");
    await page.selectOption("#send-keys", "Escape");
    await color([220,41,193]);
    assert.equal(await page.inputValue("#send-keys"), "");
    await page.keyboard.press("a");
    await color([16,128,240]);
    await page.click("#fullscreen");
    await page.waitForSelector("#toolbar-tab");
    await page.click("#toolbar-tab");
    await page.click("#lock-keys");
    await page.waitForSelector("#lock-keys[aria-pressed=true]");
    await page.keyboard.press("Escape");
    await color([220,41,193]);
    assert(await page.evaluate(() => !!document.fullscreenElement));
    await page.click("#control");
    assert.equal(await page.getAttribute("#lock-keys", "aria-pressed"), "false");
    await page.click("#control");
    await page.evaluate(() => {
      navigator.keyboard.lock = async () => {
        delete navigator.keyboard.lock;
        throw new DOMException("Permission denied", "NotAllowedError");
      };
    });
    await page.click("#lock-keys");
    await page.waitForFunction(() => document.getElementById("notice").textContent.includes("Use Send keys"));
    assert.equal(await page.getAttribute("#lock-keys", "aria-pressed"), "false");
    await page.click("#lock-keys");
    await page.waitForSelector("#lock-keys[aria-pressed=true]");
    await page.click("#fullscreen");
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.waitForSelector("#lock-keys", {state:"hidden"});
    assert.equal(await page.getAttribute("#lock-keys", "aria-pressed"), "false");
    await page.keyboard.press("a");
    await color([16,128,240]);
    console.log("Sending Escape and locking keys in full screen OK");
    cmd("popup");
    await page.waitForFunction(() => {
      const c = document.getElementById("screen");
      if (c.width !== 980) return false;
      const g = c.getContext("2d");
      const pixel = (x,y) => g.getImageData(x,y,1,1).data;
      return pixel(740,130)[0] > 135 && pixel(910,215)[2] > 220 &&
        pixel(910,215)[0] > 220 && pixel(910,330).slice(0,3).every(v => v < 15);
    });
    await shot("submenu");
    const popup = await page.locator("#screen").boundingBox();
    await page.mouse.click(popup.x + popup.width * 910/980, popup.y + popup.height * 215/500);
    await page.waitForFunction(() => document.getElementById("screen").width === 800);
    assert.equal(await page.textContent("#mode"), "Control on");
    console.log("HUD, nested popup capture, black margins and submenu click OK");
    cmd("resize");
    await page.waitForFunction(() => document.getElementById("screen").width === 642);
    await color([16,128,240]);
    await page.click("#resize");
    const exact = (target = page) => target.waitForFunction(() => {
      const {width, top, bottom} = document.getElementById("stage").getBoundingClientRect();
      const canvas = document.getElementById("screen");
      const height = Math.round(bottom * devicePixelRatio) - Math.round(top * devicePixelRatio);
      return canvas.width === (Math.round(width * devicePixelRatio) & ~1) &&
        canvas.height === (height & ~1) &&
        Math.abs(canvas.getBoundingClientRect().width * devicePixelRatio - canvas.width) < .1;
    });
    await exact();
    await page.setViewportSize({width:993, height:653});
    await exact();
    assert.equal(await page.textContent("#resize span"), "1:1");
    await cdp.send("Emulation.setDeviceMetricsOverride", {width:650, height:515, deviceScaleFactor:2, mobile:false});
    await exact();
    assert.equal(await page.locator("#screen").evaluate(el => el.width), 1300);
    await cdp.send("Emulation.setDeviceMetricsOverride", {width:854, height:627, deviceScaleFactor:1.25, mobile:false});
    await exact();
    assert.equal(await page.locator("#screen").evaluate(el => el.width), 1068);
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await page.setViewportSize({width:1250,height:800});
    const [pip] = await Promise.all([page.context().waitForEvent("page"), page.click("#detach")]);
    pip.setDefaultTimeout(7500);
    await page.waitForSelector("#detached");
    await pip.waitForSelector("#viewer.compact");
    await exact(pip);
    // Keep changing size without a pause. The host should get intermediate
    // updates as well as the final size, even in a different document.
    sizes.length = 0;
    for (let i=0; i<12; ++i) {
      await pip.setViewportSize({width:990-i*10, height:710-i*10});
      await wait(35);
    }
    assert(sizes.length >= 2, "No live updates during resize");
    await exact(pip);
    assert.deepEqual(sizes.at(-1), ["resize",880,600]);
    // A layout-only change also has to reach the new window's observer.
    await pip.locator("#viewer").evaluate(el => el.style.height = "530px");
    await exact(pip);
    await pip.locator("#viewer").evaluate(el => el.style.height = "");
    await exact(pip);
    const tab = pip.locator("#toolbar-tab");
    const drag = async x => {
      const rect = await tab.boundingBox();
      await pip.mouse.move(rect.x + rect.width/2, rect.y + 10);
      await pip.mouse.down();
      await pip.mouse.move(x, rect.y + 45, {steps:6});
      await pip.mouse.up();
      return tab.boundingBox();
    };
    const beforeDrag = sizes.length;
    assert.equal((await drag(1)).x, 0);
    assert(await pip.isHidden("#bar"));
    await tab.click();
    const right = await drag(879);
    assert.equal(right.x + right.width, 880);
    await wait(2600);
    assert(await pip.isVisible("#bar #clipboard"));
    assert(await pip.isHidden("#lock-keys"));
    await pip.selectOption("#send-keys", "Escape");
    await page.waitForFunction(() => {
      const pixels = detached.document.getElementById("screen").getContext("2d").getImageData(25,25,1,1).data;
      return pixels[0] > 193 && pixels[1] < 65 && pixels[2] > 168;
    });
    await tab.press("ArrowLeft");
    assert((await tab.boundingBox()).x < right.x);
    await tab.click();
    assert(await pip.isHidden("#bar"));
    assert.equal(sizes.length, beforeDrag, "Moving or opening the tab changed the host size");
    await pip.setViewportSize({width:640,height:480});
    await exact(pip);
    const moved = await tab.boundingBox();
    assert(Math.abs(moved.x / (640 - moved.width) - .95) < .001);
    console.log("Live detached resizing and movable toolbar tab OK");
    if (await page.evaluate(() => !!session.decoder)) {
      // Simulate a platform decoder accepting frames but never calling
      // output or error. Saturate all three credits on the real connection.
      await page.evaluate(() => {
        window.originalSocket = session.ws;
        window.realDecode = VideoDecoder.prototype.decode;
        window.dropped = 0;
        window.stalledDecoder = null;
        VideoDecoder.prototype.decode = function(chunk) {
          if (!window.stalledDecoder && chunk.type === "key") window.stalledDecoder = this;
          if (this === window.stalledDecoder) { ++window.dropped; return; }
          return window.realDecode.call(this, chunk);
        };
      });
      await pip.setViewportSize({width:714,height:504});
      await page.waitForFunction(() => window.dropped > 0);
      cmd("animate");
      await page.waitForFunction(() => window.dropped === 3);
      await exact(pip);
      assert(await page.evaluate(() => session.softwareDecode && !session.jpeg &&
        session.ws === window.originalSocket && controlling() && resizing));
      // Repeat on a static source. The host must refresh it even when
      // there is no further XDamage, this time using in-session JPEG.
      await page.evaluate(() => window.stalledDecoder = null);
      await pip.setViewportSize({width:690,height:492});
      await exact(pip);
      assert(await page.evaluate(() => {
        VideoDecoder.prototype.decode = window.realDecode;
        return session.codec === "JPEG" && session.ws === window.originalSocket &&
          controlling() && resizing;
      }));
      console.log("Stalled decoder recovery, fresh keyframe and in-session JPEG fallback OK");
    }
    cmd("paint");
    await page.waitForFunction(() => {
      const pixels = detached.document.getElementById("screen").getContext("2d").getImageData(25,25,1,1);
      return pixels.data[0] > 200 && pixels.data[2] < 60;
    });
    await page.click("#return");
    await exact();
    await page.setViewportSize({width:1150,height:752});
    await exact();
    await page.setViewportSize({width:1250,height:800});
    await exact();
    await page.click("#resize");
    await color([241,187,19]);
    assert.equal(await page.textContent("#mode"), "Control on");
    await page.click("#screen");
    await page.keyboard.press("a");
    await color([16,128,240]);
    console.log("Pixel-matched host resizing, detach and return OK");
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
    assert(await page.isHidden("#resize"));
    const activeWindow = () => execFileSync("xprop", ["-root", "_NET_ACTIVE_WINDOW"], {encoding:"utf8"}).trim();
    const first = activeWindow();
    await page.selectOption("#send-keys", "AltLeft Tab");
    await wait(450);
    assert.notEqual(activeWindow(), first, "Alt+Tab did not switch host windows");
    await page.selectOption("#send-keys", "AltLeft ShiftLeft Tab");
    await wait(450);
    assert.equal(activeWindow(), first, "Alt+Shift+Tab did not switch back");
    console.log("Host window switching through Send keys OK");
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
    assert.deepEqual(await page.evaluate(() => {
      const windows = [{kind:"window", visible:true, x:3710, y:50, width:500, height:400},
        {kind:"window", visible:true, x:3414, y:1160, width:424, height:391}];
      labelDisplays([...windows, {kind:"monitor", name:"DP-0", x:0, y:0, width:3840, height:2160},
        {kind:"monitor", name:"DP-2", x:3840, y:0, width:3840, height:2160}]);
      return windows.map(w => w.display);
    }), ["DP-2","DP-0"]);
    cmd("close");
    await page.getByText("This window has closed.").waitFor();
    console.log("Source switch and close OK");
    await keyboardTest(page, url);
    // Use a clean, disposable Chrome profile on the Xvfb desktop as a real source.
    hostBrowser = await chromium.launch({executablePath: process.env.CHROME || "/usr/bin/google-chrome",
      headless:false, chromiumSandbox:true, args:["--ozone-platform=x11"]});
    const hostPage = await hostBrowser.newPage({viewport:{width:1080,height:720}});
    hostPage.setDefaultTimeout(5000);
    // Provide a secure origin for the host's Clipboard API, entirely inside the fixture.
    await hostPage.route("http://localhost/**", route => route.fulfill({contentType:"text/html", body:"<body></body>"}));
    await hostPage.goto("http://localhost/");
    await hostPage.context().grantPermissions(["clipboard-write"], {origin:"http://localhost"});
    await hostPage.setContent('<title>Jade sample</title><body style="background:#00bf88"><input style="position:fixed;left:40%;top:40%;width:20%;height:20%;background:#00bf88">');
    // The browser can finish loading the page before Openbox publishes its window.
    for (let i=0; i<50; ++i) {
      if (execFileSync("./xshare-capture", ["list"], {encoding:"utf8"}).includes(Buffer.from("Jade sample").toString("hex"))) break;
      await wait(50);
    }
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
    await page.keyboard.insertText("éÉê@€");
    await hostPage.waitForFunction(() => document.querySelector("input").value === "helloéÉê@€");
    await page.keyboard.down("ControlLeft");
    for (const type of ["keydown", "keyup"])
      await page.dispatchEvent("#client-text", type, {code:"KeyQ", key:"a", ctrlKey:true});
    await page.keyboard.up("ControlLeft");
    await page.keyboard.insertText("été");
    await hostPage.waitForFunction(() => document.querySelector("input").value === "été");
    await page.keyboard.insertText(accents);
    await hostPage.waitForFunction(text => document.querySelector("input").value === text, "été" + accents)
      .catch(async () => assert.equal(await hostPage.inputValue("input"), "été" + accents));
    console.log("Chrome to Chrome video and typing OK");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {origin:new URL(url).origin});
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    const expectClipboard = async expected => {
      for (let i = 0; i < 50; i++) {
        if (await clipboard() === expected) return;
        await wait(50);
      }
      assert.equal(await clipboard(), expected);
    };
    await page.click("#clipboard");
    await page.evaluate(() => navigator.clipboard.writeText("client sentinel"));
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Control+c");
    await expectClipboard("été" + accents);
    const pasted = "Client → host 🎨 €".repeat(6000);
    await page.evaluate(text => navigator.clipboard.writeText(text), pasted);
    await page.keyboard.press("Control+v");
    await hostPage.waitForFunction(text => document.querySelector("input").value === text, pasted);
    await page.evaluate(() => navigator.clipboard.writeText("unchanged"));
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Control+x");
    await hostPage.waitForFunction(() => document.querySelector("input").value === "");
    await expectClipboard(pasted);
    // Force multi-chunk WebSocket and X11 transfers in both directions. The
    // browsers can re-encode PNGs, so compare decoded pixels, not the files.
    await hostPage.evaluate(() => {
      document.addEventListener("paste", event => {
        event.preventDefault();
        const file = event.clipboardData.files[0];
        if (file?.type === "image/png") window.pastedPNG = file;
      }, {once:true});
      document.addEventListener("copy", event => {
        event.preventDefault();
        navigator.clipboard.write([new ClipboardItem({"image/png":window.pastedPNG})]);
      }, {once:true});
    });
    const imageSize = await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(1024, 768);
      const ctx = canvas.getContext("2d");
      const pixels = ctx.createImageData(canvas.width, canvas.height);
      for (let i=0; i<pixels.data.length; i+=65536)
        crypto.getRandomValues(pixels.data.subarray(i,i+65536));
      for (let i=3; i<pixels.data.length; i+=4) pixels.data[i] = 255;
      ctx.putImageData(pixels,0,0);
      window.original = pixels.data;
      const png = await canvas.convertToBlob();
      await navigator.clipboard.write([new ClipboardItem({"image/png":png})]);
      return png.size;
    });
    assert(imageSize > 1024*1024);
    await page.keyboard.press("Control+v");
    await hostPage.waitForFunction(() => window.pastedPNG?.size > 1024*1024);
    await page.evaluate(() => navigator.clipboard.writeText("waiting for host image"));
    await page.keyboard.press("Control+c");
    const matches = await page.evaluate(async () => {
      for (let i=0; i<75; ++i) {
        const [item] = await navigator.clipboard.read();
        if (item.types.includes("image/png")) {
          const bitmap = await createImageBitmap(await item.getType("image/png"));
          const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
          ctx.drawImage(bitmap,0,0);
          const pixels = ctx.getImageData(0,0,bitmap.width,bitmap.height).data;
          return bitmap.width === 1024 && bitmap.height === 768 && pixels.every((v,k) => v === original[k]);
        }
        await new Promise(resolve => setTimeout(resolve,80));
      }
      return false;
    });
    assert(matches, "Missing or corrupted PNG");
    console.log("PNG clipboard round trip OK,",imageSize,"bytes");
    await page.click("#clipboard");
    await page.evaluate(() => navigator.clipboard.writeText("local only"));
    await page.keyboard.type("host only");
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Control+c");
    await wait(300);
    assert.equal(await clipboard(), "local only");
    await page.click("#screen");
    console.log("Opt-in clipboard copy, cut and Unicode paste OK");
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
      return c.hidden && document.getElementById("cursor-details").textContent === "Transparent" &&
        getComputedStyle(document.getElementById("screen")).cursor === "default";
    });
    await page.selectOption("#cursor-mode", "host");
    assert(await page.isHidden("#cursor"));
    assert.equal(await page.locator("#screen").evaluate(el => getComputedStyle(el).cursor), "none");
    await page.selectOption("#cursor-mode", "auto");
    assert.equal(await page.evaluate(() => document.activeElement.id), "client-text");
    await hostPage.evaluate(() => document.querySelector("input").style.cursor = "pointer");
    await page.waitForSelector("#cursor");
    assert.equal(await page.locator("#screen").evaluate(el => getComputedStyle(el).cursor), "none");
    console.log("Custom cursor pixels, hotspot, transparent fallback and recovery OK");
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
