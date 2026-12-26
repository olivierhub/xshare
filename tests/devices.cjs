// Run only via tests/audio.sh devices. Never access a physical device.
const { chromium } = require("playwright");
const { execFileSync, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const assert = require("node:assert/strict");
const read = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function nodes() {
  return JSON.parse(execFileSync("pw-dump")).filter(n => n.type === "PipeWire:Interface:Node")
    .map(n => n.info.props["node.name"]).filter(name => name?.startsWith("xshare.")).sort();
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
    await expectNodes("camera", "microphone");
    const options = {encoding:"buffer", timeout:8000, maxBuffer:16*1024*1024};
    const [audio, video] = await Promise.all([
      read("sh", ["-c", "parec --device=xshare.microphone --raw --rate=48000 --channels=1 --format=s16le | head -c 192000"], options),
      read("gst-launch-1.0", ["-q", "pipewiresrc", "target-object=xshare.camera", "num-buffers=12",
        "!", "video/x-raw,format=YUY2,width=640,height=480", "!", "fdsink", "fd=1"], options)
    ]);
    const pcm = new Int16Array(audio.stdout.buffer, audio.stdout.byteOffset, audio.stdout.length/2);
    assert.equal(pcm.length, 96000);
    assert(pcm.some(v => Math.abs(v)>500), "No audio from the test microphone");
    const frame = 640*480*2;
    assert.equal(video.stdout.length, frame*12);
    assert(!video.stdout.subarray(0,frame).equals(video.stdout.subarray(-frame)), "Camera did not update");
    // Reconnect like the OBS PipeWire Video plugin after a YUY2 consumer.
    const bgra = await read("gst-launch-1.0", ["-q", "pipewiresrc", "target-object=xshare.camera",
      "num-buffers=3", "!", "video/x-raw,format=BGRA,width=640,height=480", "!", "fdsink", "fd=1"], options);
    assert.equal(bgra.stdout.length, 640*480*4*3);
    assert(!bgra.stdout.subarray(0,frame*2).equals(bgra.stdout.subarray(-frame*2)));
    console.log("Chrome microphone to PulseAudio and camera to PipeWire OK");
    await page.click("#camera");
    await expectNodes("microphone");
    const [pip] = await Promise.all([page.context().waitForEvent("page"), page.click("#detach")]);
    pip.setDefaultTimeout(7500);
    await pip.click("#toolbar-tab.sharing");
    await start("camera", pip);
    await expectNodes("camera", "microphone");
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
    await start("camera");
    await page.click("#back-btn");
    await expectNodes();
    assert(await page.evaluate(() => tracks.every(t => t.readyState === "ended")));
    // Drop the transport without first sending the device-off commands.
    await page.locator("#grid .tile").filter({hasText:"Sound fixture"}).click();
    await page.waitForSelector("#screen");
    await page.click("#control");
    await start("camera");
    await start("microphone");
    await expectNodes("camera", "microphone");
    await page.evaluate(() => session.ws.close());
    await expectNodes();
    await page.waitForFunction(() => tracks.every(t => t.readyState === "ended"));
    console.log("Independent controls, permission denial, source switch and disconnect cleanup OK");
  } catch (e) {
    console.error(await page.locator("body").innerText(), nodes());
    throw e;
  } finally { await browser.close(); }
})().catch(err => {console.error(err); process.exitCode = 1;});
