// Run only via tests/audio.sh devices. Never access a physical device.
const { chromium } = require("playwright");
const { execFileSync, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const assert = require("node:assert/strict");
const read = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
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
    headless:true, chromiumSandbox:true, args:["--use-fake-device-for-media-stream","--use-fake-ui-for-media-stream"]});
  const page = await browser.newPage({viewport:{width:1250,height:800}});
  page.setDefaultTimeout(7500);
  page.on("pageerror", e => console.error("Page error",e));
  try {
    await page.goto(process.env.XSHARE_URL);
    await page.locator("#grid .tile").filter({hasText:"Sound fixture"}).click();
    await page.waitForSelector("#screen");
    assert(await page.isHidden("#camera"));
    await page.click("#control");
    await expectNodes();
    await page.evaluate(() => {
      const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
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
    await start("microphone");
    await start("camera");
    await expectNodes("camera", "microphone", "video");
    checkCamera();
    const options = {encoding:"buffer", timeout:8000, maxBuffer:16*1024*1024};
    async function frames(node, format) {
      const {stdout} = await read("gst-launch-1.0", ["-q", "pipewiresrc", "target-object=xshare."+node,
        "num-buffers=12", "!", "video/x-raw,format="+format+",width=640,height=480",
        "!", "fdsink", "fd=1"], options);
      const size = 640*480*(format === "YUY2" ? 2 : 4);
      assert.equal(stdout.length, size*12);
      assert(!stdout.subarray(0,size).equals(stdout.subarray(-size)), node+" did not update");
    }
    const [audio] = await Promise.all([
      read("sh", ["-c", "parec --device=xshare.microphone --raw --rate=48000 --channels=1 --format=s16le | head -c 192000"], options),
      frames("camera", "YUY2"), frames("video", "BGRA")
    ]);
    const pcm = new Int16Array(audio.stdout.buffer, audio.stdout.byteOffset, audio.stdout.length/2);
    assert.equal(pcm.length, 96000);
    assert(pcm.some(v => Math.abs(v)>500), "No audio from the test microphone");
    await frames("camera", "BGRA");
    console.log("Chrome microphone and simultaneous webcam and production outputs OK");
    await page.click("#camera");
    await expectNodes("microphone");
    const [pip] = await Promise.all([page.context().waitForEvent("page"), page.click("#detach")]);
    pip.setDefaultTimeout(7500);
    await pip.click("#toolbar-tab.sharing");
    await start("camera", pip);
    await expectNodes("camera", "microphone", "video");
    checkCamera();
    await frames("video", "BGRA");
    await pip.click("#control");
    assert(!await pip.locator("#toolbar-tab.sharing").count());
    await expectNodes();
    assert(await page.evaluate(() => tracks.length === 3 && tracks.every(t => t.readyState === "ended")));
    await page.click("#return");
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
    await start("camera");
    await expectNodes("camera", "video");
    await page.click("#back-btn");
    await expectNodes();
    assert(await page.evaluate(() => tracks.every(t => t.readyState === "ended")));
    // Drop the transport without first sending the device-off commands.
    await page.locator("#grid .tile").filter({hasText:"Sound fixture"}).click();
    await page.waitForSelector("#screen");
    await page.click("#control");
    await start("camera");
    await start("microphone");
    await expectNodes("camera", "microphone", "video");
    await page.evaluate(() => session.ws.close());
    await expectNodes();
    await page.waitForFunction(() => tracks.every(t => t.readyState === "ended"));
    console.log("Independent controls, permission denial, source switch and disconnect cleanup OK");
  } catch (e) {
    console.error(await page.locator("body").innerText(), nodes());
    throw e;
  } finally { await browser.close(); }
})().catch(err => {console.error(err); process.exitCode = 1;});
