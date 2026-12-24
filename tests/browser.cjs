const { chromium } = require("playwright");
const { spawn } = require("node:child_process");
const assert = require("node:assert/strict");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];
function start(command, args=[]) {
  const proc = spawn(command, args, {stdio:["pipe","pipe","inherit"]});
  children.push(proc);
  return proc;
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
    await page.click("#back-btn");
    await page.click("#window-tab");
    await page.getByText("Violet canvas",{exact:true}).click();
    await color([16,128,240]);
    cmd("close");
    await page.getByText("This window has closed.").waitFor();
    console.log("Source switch and close OK");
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
