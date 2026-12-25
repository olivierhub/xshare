const { chromium } = require("playwright");
const assert = require("node:assert/strict");

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME || "/usr/bin/google-chrome",
    headless:true, chromiumSandbox:true, args:["--mute-audio"]});
  try {
    const page = await browser.newPage({viewport:{width:1250,height:800}});
    page.setDefaultTimeout(7500);
    page.on("pageerror", e => console.error("Page error",e));
    // Measure samples actually decoded and scheduled by Web Audio in Chrome.
    await page.addInitScript(() => {
      // Tap the signal going to the speakers, after the volume control.
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function(destination, ...args) {
        if (destination instanceof AudioDestinationNode) {
          const meter = this.context.createAnalyser();
          connect.call(this, meter);
          const data = new Float32Array(meter.fftSize);
          window.peak = () => {
            meter.getFloatTimeDomainData(data);
            return Math.max(...data);
          };
        }
        return connect.call(this, destination, ...args);
      };
      const start = AudioBufferSourceNode.prototype.start;
      window.levels = [];
      AudioBufferSourceNode.prototype.start = function(...args) {
        const samples = this.buffer.getChannelData(0);
        const amplitude = hz => {
          let x=0, y=0;
          for (let i=0; i<samples.length; ++i) {
            const angle = 2*Math.PI*i*hz/this.buffer.sampleRate;
            x += samples[i]*Math.cos(angle);
            y += samples[i]*Math.sin(angle);
          }
          return Math.hypot(x,y)/samples.length;
        };
        window.levels.push([amplitude(440),amplitude(1000)]);
        return start.apply(this,args);
      };
    });
    try {
      await page.goto(process.env.XSHARE_URL);
      await page.locator("#grid .tile").filter({hasText:"Sound fixture"}).click();
      await page.waitForSelector("#screen");
      assert.equal(await page.getAttribute("#sound","aria-pressed"),"false");
      assert(await page.isHidden("#volume"));
      await page.click("#sound");
      assert.equal(await page.inputValue("#volume"),"100");
      await page.waitForTimeout(1000);
      assert.equal(await page.evaluate(() => levels.length),0);
      console.log("play");
      await page.waitForFunction(() => levels.length > 20);
      let samples = await page.evaluate(() => levels);
      assert(samples.some(([app]) => app > .05), "App audio missing");
      assert(samples.every(([,other]) => other < .02), "Unrelated app leaked");
      await page.waitForFunction(() => window.peak?.() > .2);
      await page.fill("#volume", "50");
      await page.waitForFunction(() => peak() > .1 && peak() < .15);
      assert.equal(await page.textContent("#volume-level"), "50%");
      if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS + "/volume.png"});
      await page.click("#control");
      await page.click("#fullscreen");
      await page.waitForFunction(() => document.fullscreenElement &&
        getComputedStyle(document.getElementById("volume-control")).opacity === "0");
      await page.mouse.move(625,760);
      await page.waitForFunction(() => getComputedStyle(document.getElementById("volume-control")).opacity === "1");
      if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS + "/volume-full.png"});
      const slider = await page.locator("#volume").boundingBox();
      await page.mouse.move(slider.x + slider.width / 2, slider.y + slider.height / 2);
      await page.mouse.down();
      await page.mouse.move(slider.x + slider.width - 3, slider.y + slider.height / 2, {steps:5});
      await page.mouse.up();
      assert.equal(await page.inputValue("#volume"), "100");
      assert.equal(await page.evaluate(() => document.activeElement.id), "client-text");
      await page.locator("#volume").press("Home");
      const before = await page.evaluate(() => levels.length);
      await page.waitForFunction(n => levels.length > n + 10 && peak() === 0, before);
      assert.equal(await page.getAttribute("#sound","aria-pressed"),"true");
      await page.locator("#volume").press("End");
      await page.waitForFunction(() => peak() > .2);
      await page.fill("#volume","50");
      await page.evaluate(() => document.exitFullscreen());
      console.log("Playback levels, local silence and full-screen controls OK");
      await page.click("#hud-btn");
      await page.waitForFunction(() => parseFloat(document.getElementById("hud-rate").textContent) > 0);
      console.log("Waiting for playback, app audio isolation, Opus decoding and HUD OK");
      console.log("stop");
      await page.waitForFunction(() => document.getElementById("sound").textContent.includes("Waiting"));
      await page.click("#sound");
      assert.equal(await page.getAttribute("#sound","aria-pressed"),"false");
      assert(await page.isHidden("#volume"));
      await page.click("#back-btn");
      await page.reload();
      await page.waitForSelector("#grid .tile");
      await page.click("#monitor-tab");
      await page.click("#grid .tile");
      await page.waitForSelector("#screen");
      await page.evaluate(() => levels.length=0);
      await page.click("#sound");
      assert.equal(await page.inputValue("#volume"),"50");
      await page.waitForFunction(() => levels.some(([,other]) => other > .05));
      await page.click("#back-btn");
      await page.waitForSelector("#grid .tile");
      console.log("Stream removal, mute and desktop mix OK");
      // Real Chromium places the audio service in a separate process.
      assert(process.env.PULSE_SINK === "xshare_sink" && process.env.XSHARE_TEST === process.env.DISPLAY);
      const host = await chromium.launch({executablePath:process.env.CHROME || "/usr/bin/google-chrome",
        headless:false, chromiumSandbox:true, args:["--ozone-platform=x11"]});
      try {
        const source = await host.newPage();
        await source.setContent('<title>Audio probe</title><button>Play</button>');
        await source.evaluate(() => {
          document.querySelector("button").onclick = () => {
            const ctx = new AudioContext();
            const test = ctx.createOscillator(), gain = ctx.createGain();
            gain.gain.value = .25;
            test.connect(gain).connect(ctx.destination);
            test.start();
          };
        });
        await source.click("button");
        await page.waitForTimeout(700);
        await page.click("#window-tab");
        await page.click("#reload");
        await page.locator("#grid .tile").filter({hasText:"Audio probe"}).click();
        await page.waitForSelector("#screen");
        await page.evaluate(() => levels.length=0);
        await page.click("#sound");
        await page.waitForFunction(() => levels.length > 20);
        samples = await page.evaluate(() => levels);
        assert(samples.some(([app]) => app > .05) && samples.every(([,other]) => other < .02));
        console.log("Chrome child-process audio isolated OK");
      } finally { await host.close(); }
    } catch (e) {
      console.error(await page.locator("body").innerText(),await page.evaluate(() => levels.slice(-2)));
      throw e;
    }
  } finally { await browser.close(); }
})().catch(err => {console.error(err); process.exitCode = 1;});
