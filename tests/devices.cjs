// Run only via tests/audio.sh devices. Never access a physical device.
const { chromium } = require("playwright");
const { execFileSync, execFile } = require("node:child_process");
const fs = require("node:fs");
const { promisify } = require("node:util");
const assert = require("node:assert/strict");
const read = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function testCards() {
  if (process.env.XSHARE_TEST_V4L2 !== "1") return [];
  const root = "/sys/devices/virtual/video4linux";
  const entries = fs.readdirSync(root).filter(n => /^video\d+$/.test(n));
  return ["Xshare V4L2", "Xshare V4L2 (2)"].map(label => {
    const entry = entries.find(n => fs.readFileSync(root+"/"+n+"/name", "utf8").trim() === label);
    assert(entry, "Missing test card " + label);
    const path = "/dev/" + entry;
    assert.match(execFileSync("v4l2-ctl", ["-d", path, "-D"], {encoding:"utf8"}), /v4l2 loopback/);
    return {path, state:() => fs.readFileSync(root+"/"+entry+"/state", "utf8").trim()};
  });
}
const cards = testCards();
function checkCards(state) {
  for (const card of cards) assert.equal(card.state(), state, card.path);
}
function sources() {
  return JSON.parse(execFileSync("pw-dump")).filter(n => n.type === "PipeWire:Interface:Node")
    .map(n => n.info.props).filter(p => p["node.name"]?.startsWith("xshare."));
}
function nodes() {
  return sources().map(p => p["node.name"]).sort();
}
function checkCamera() {
  const props = sources();
  // Match obs-pwvideo 0.2.4's registry filter without preselecting a target.
  const videos = props.filter(p => p["media.type"] === "Video" &&
    p["media.class"] === "Stream/Output/Video" && p["media.role"] === "Production");
  assert.equal(videos.length, 1);
  assert.equal(videos[0]["node.name"], "xshare.video");
  assert.equal(videos[0]["node.description"], "Xshare Video");
  assert(videos[0]["object.serial"] != null);
  const camera = props.find(p => p["node.name"] === "xshare.camera");
  assert.equal(camera["node.description"], "Xshare Camera");
  assert.equal(camera["media.type"], "Video");
  assert.equal(camera["media.class"], "Video/Source");
  assert.equal(camera["media.role"], "Camera");
  assert.equal(camera["node.virtual"], true);
}
async function expectNodes(...names) {
  const expected = names.map(name => "xshare." + name);
  for (let i=0; i<30; ++i) {
    if (nodes().join() === expected.join()) return;
    await wait(100);
  }
  assert.deepEqual(nodes(), expected);
}
(async () => {
  assert(process.env.DISPLAY === process.env.XSHARE_TEST && process.env.PIPEWIRE_RUNTIME_DIR);
  const browser = await chromium.launch({executablePath:process.env.CHROME || "/usr/bin/google-chrome",
    headless:true, chromiumSandbox:true, args:["--use-fake-device-for-media-stream=fps=30","--use-fake-ui-for-media-stream"]});
  const page = await browser.newPage({viewport:{width:1250,height:800}});
  page.setDefaultTimeout(7500);
  page.on("pageerror", e => console.error("Page error",e));
  try {
    await page.goto(process.env.XSHARE_URL);
    await page.locator("#grid .tile").filter({hasText:"Sound fixture"}).click();
    await page.waitForSelector("#screen");
    assert(await page.isHidden("#camera"));
    assert(await page.isHidden("#camera-menu"));
    await page.click("#control");
    await expectNodes();
    checkCards("output");
    await page.evaluate(() => {
      const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const configure = VideoEncoder.prototype.configure;
      window.configs = [];
      VideoEncoder.prototype.configure = function(config) {
        configs.push(config);
        configure.call(this, config);
      };
      window.tracks = [];
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await gum(constraints);
        tracks.push(...stream.getTracks());
        return stream;
      };
    });
    const start = async (name, target = page) => {
      await target.click("#"+name);
      await target.waitForSelector("#"+name+"[aria-pressed=true]");
    };
    const settings = async (target, size, fps, bitrate) => {
      await target.click("#camera-menu");
      await target.selectOption("#camera-size", size);
      await target.selectOption("#camera-fps", fps);
      await target.selectOption("#camera-bitrate", bitrate);
      await target.keyboard.press("Escape");
      assert(await target.isHidden("#camera-settings"));
      assert.equal(await target.getAttribute("#camera", "aria-pressed"), "false");
    };
    await start("microphone");
    await start("camera");
    await expectNodes("camera", "microphone", "video");
    checkCamera();
    checkCards("capture");
    assert.match(await page.textContent("#notice"), cards.length ? /Xshare V4L2/ : /Xshare Camera/);
    const options = {encoding:"buffer", timeout:8000, maxBuffer:16*1024*1024};
    async function frames(node, format, width=640, height=480, fps=15) {
      const count = width > 640 ? 4 : 12;
      const source = node.startsWith("/dev/") ? ["v4l2src", "device="+node] :
        ["pipewiresrc", "target-object=xshare."+node];
      const {stdout} = await read("gst-launch-1.0", ["-q", ...source,
        "num-buffers="+count, "!", `video/x-raw,format=${format},width=${width},height=${height},framerate=${fps}/1`,
        "!", "fdsink", "fd=1"], {...options, maxBuffer:36*1024*1024});
      const size = width*height*(format === "YUY2" ? 2 : 4);
      assert.equal(stdout.length, size*count);
      assert(!stdout.subarray(0,size).equals(stdout.subarray(-size)), node+" did not update");
    }
    const [audio] = await Promise.all([
      read("sh", ["-c", "parec --device=xshare.microphone --raw --rate=48000 --channels=1 --format=s16le | head -c 192000"], options),
      frames("camera", "YUY2"), frames("video", "BGRA"),
      ...cards.map(card => frames(card.path, "YUY2"))
    ]);
    const pcm = new Int16Array(audio.stdout.buffer, audio.stdout.byteOffset, audio.stdout.length/2);
    assert.equal(pcm.length, 96000);
    assert(pcm.some(v => Math.abs(v)>500), "No audio from the test microphone");
    await frames("camera", "BGRA");
    console.log("Chrome microphone and simultaneous webcam and production outputs OK");
    await page.click("#camera");
    await expectNodes("microphone");
    checkCards("output");
    const [pip] = await Promise.all([page.context().waitForEvent("page"), page.click("#detach")]);
    pip.setDefaultTimeout(7500);
    await pip.click("#toolbar-tab.sharing");
    await settings(pip, "1280x720", "30", "3000");
    await start("camera", pip);
    await expectNodes("camera", "microphone", "video");
    checkCamera();
    const serial = sources().find(p => p["node.name"] === "xshare.camera")["object.serial"];
    await pip.click("#camera-menu");
    assert(await pip.isDisabled("#camera-size") && await pip.isDisabled("#camera-fps"));
    await pip.selectOption("#camera-bitrate", "500");
    await pip.waitForFunction(() => /[1-9].*Mbps/.test(document.getElementById("camera-live").textContent));
    await pip.keyboard.press("Escape");
    assert.deepEqual(await page.evaluate(() => configs.map(c => [c.width,c.height,c.framerate,c.bitrate])),
      [[640,480,15,800000],[1280,720,30,3000000],[1280,720,30,500000]]);
    // OBS's camera portal reconnects by node ID with its saved resolution.
    // Directly target the node so PipeWire actually attempts the bad link.
    for (const name of ["xshare.video", "xshare.camera"]) {
      const source = sources().find(p => p["node.name"] === name);
      await assert.rejects(read("gst-launch-1.0", ["-q", "pipewiresrc", "path="+source["object.id"],
        "num-buffers=1", "!", "video/x-raw,format=BGRA,width=640,height=480", "!", "fakesink"],
        {timeout:5000, env:{...process.env, LC_ALL:"C"}}), err => /no more input formats/.test(err.stderr));
      assert.equal(sources().find(p => p["node.name"] === name)?.["object.serial"], source["object.serial"]);
    }
    assert.equal(sources().find(p => p["node.name"] === "xshare.camera")["object.serial"], serial);
    await Promise.all([frames("video", "BGRA", 1280,720,30), frames("camera", "YUY2", 1280,720,30),
      ...cards.map(card => frames(card.path, "YUY2", 1280,720,30))]);
    await pip.click("#control");
    assert(!await pip.locator("#toolbar-tab.sharing").count());
    await expectNodes();
    checkCards("output");
    assert(await page.evaluate(() => tracks.length === 3 && tracks.every(t => t.readyState === "ended")));
    await page.click("#return");
    assert.equal(await page.evaluate(() => localStorage.getItem("xshare-camera-bitrate")), "500");
    console.log("Detached 720p, live bitrate, rejected 480p links and saved preferences OK");
    // Permission may arrive after the user cancels or changes sources.
    await page.evaluate(() => {
      const gum = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async constraints => {
        navigator.mediaDevices.getUserMedia = gum;
        const stream = await gum(constraints);
        return new Promise(resolve => window.finishPrompt = () => resolve(stream));
      };
    });
    await page.click("#control");
    await page.evaluate(() => {
      const gum = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async () => {
        navigator.mediaDevices.getUserMedia = gum;
        throw new DOMException("Permission denied", "NotAllowedError");
      };
    });
    await page.click("#camera");
    await page.waitForFunction(() => document.getElementById("notice").textContent.includes("camera permission"));
    await expectNodes();
    await page.click("#microphone");
    await page.waitForFunction(() => !!window.finishPrompt);
    await page.click("#control");
    await page.evaluate(() => finishPrompt());
    await page.waitForFunction(() => tracks.every(t => t.readyState === "ended"));
    await expectNodes();
    await page.click("#control");
    await expectNodes();
    await settings(page, "1920x1080", "15", "0");
    await start("camera");
    await expectNodes("camera", "video");
    await Promise.all([frames("video","BGRA",1920,1080), frames("camera","YUY2",1920,1080),
      ...cards.map(card => frames(card.path,"YUY2",1920,1080))]);
    console.log("1080p camera outputs OK");
    await page.click("#camera");
    await expectNodes();
    await settings(page, "320x240", "15", "250");
    await start("camera");
    await expectNodes("camera", "video");
    await frames("camera", "YUY2", 320,240);
    await page.click("#back-btn");
    await expectNodes();
    assert(await page.evaluate(() => tracks.every(t => t.readyState === "ended")));
    // Drop the transport without first sending the device-off commands.
    await page.locator("#grid .tile").filter({hasText:"Sound fixture"}).click();
    await page.waitForSelector("#screen");
    await page.click("#control");
    // A viewer without VideoEncoder still has the original JPEG path.
    await page.evaluate(() => {
      window.VideoEncoder = undefined;
      configureDevices(["camera", "microphone"], true);
    });
    assert(await page.isHidden("#camera-menu"));
    await start("camera");
    await start("microphone");
    await expectNodes("camera", "microphone", "video");
    await frames("camera", "YUY2");
    console.log("240p VP8 and legacy JPEG camera OK");
    await page.evaluate(() => session.ws.close());
    await expectNodes();
    checkCards("output");
    if (cards.length) console.log("Both V4L2 outputs, restart and cleanup OK");
    await page.waitForFunction(() => tracks.every(t => t.readyState === "ended"));
    console.log("Independent controls, permission denial, source switch and disconnect cleanup OK");
  } catch (e) {
    console.error(await page.locator("body").innerText(), nodes());
    throw e;
  } finally { await browser.close(); }
})().catch(err => {console.error(err); process.exitCode = 1;});
