const assert = require("node:assert/strict");

// A simulated 4K source, displayed at 720p. Deliberately keep the host
// pointer far from the local one, as with a delayed or constrained pointer.
module.exports = async function cursorTest(browser, base) {
  const client = await browser.newPage({viewport:{width:1250,height:800}});
  const cursor = client.locator("#cursor");
  const screen = client.locator("#screen");
  const css = () => screen.evaluate(el => getComputedStyle(el).cursor);
  const mode = value => client.selectOption("#cursor-mode", value);
  const assertLocal = async (x, y, hotX, hotY) => {
    const rect = await cursor.boundingBox();
    assert(rect && rect.width === 34 && rect.height === 50, "Local cursor was resized or hidden");
    assert(Math.abs(rect.x + hotX - x) < .5 && Math.abs(rect.y + hotY - y) < .5,
      "Local cursor hotspot did not follow the pointer");
    assert.equal(await css(), "none");
  };
  const assertHost = async () => {
    const rect = await cursor.boundingBox(), video = await screen.boundingBox();
    assert(Math.abs(rect.width - video.width * 34 / 3840) < .1);
    assert(Math.abs(rect.height - video.height * 50 / 2160) < .1);
    assert(Math.abs(rect.x + rect.width * 8 / 34 - video.x - video.width / 4) < .1);
    assert(Math.abs(rect.y + rect.height * 6 / 50 - video.y - video.height / 4) < .1);
  };
  try {
    await client.goto(base);
    await client.evaluate(() => {
      selected = {app:"Cursor fixture"};
      viewOnly = false;
      clientLayout = typedKeys = true;
      page("viewer");
      // No live socket. Input stays in the test while we supply cursor packets.
      session = {ws:{readyState:3,close(){}},frames:0};
      const frame = new OffscreenCanvas(1280,720);
      frame.getContext("2d").fillRect(0,0,1280,720);
      paint(session, frame.transferToImageBitmap());
      window.sampleCursor = (kind, hotX = 10, hotY = 10) => {
        const bitmap = kind === "visible" || kind === "blank";
        const packet = new Uint8Array(bitmap ? 17 + 34 * 50 * 4 : kind === "motion" ? 9 : 2);
        packet[0] = 4;
        const data = new DataView(packet.buffer,1);
        if (kind !== "outside") {
          const fields = [960,540,3840,2160];
          if (bitmap) fields.push(34,50,hotX,hotY);
          fields.forEach((v,i) => data.setUint16(2*i,v));
        }
        if (kind === "visible") packet.fill(255,17);
        updateCursor(session,packet.buffer);
      };
      setControl(true);
    });
    await client.mouse.move(440,312);
    assert.equal(await css(), "default");
    await client.evaluate(() => sampleCursor("visible"));
    await assertLocal(440,312,10,10);
    await client.mouse.down();
    await client.mouse.move(730,490);
    await client.evaluate(() => {
      sampleCursor("visible",8,6);
      sampleCursor("motion");
    });
    await assertLocal(730,490,8,6);
    await client.mouse.up();
    await mode("host");
    await assertHost();
    await mode("arrow");
    assert(await cursor.isHidden());
    assert.equal(await css(), "default");
    await mode("hidden");
    assert(await cursor.isHidden());
    assert.equal(await css(), "none");
    await mode("auto");
    await assertLocal(730,490,8,6);
    await client.setViewportSize({width:980,height:700});
    await client.waitForFunction(() => document.getElementById("screen").clientWidth < 1000);
    await assertLocal(730,490,8,6);
    await client.evaluate(() => sampleCursor("outside"));
    assert(await cursor.isHidden());
    assert.equal(await css(), "default");
    await client.evaluate(() => sampleCursor("visible",8,6));
    await assertLocal(730,490,8,6);
    await client.mouse.move(40,25);
    assert(await cursor.isHidden());
    await client.click("#control");
    assert(await client.isHidden("#cursor-controls"));
    await assertHost();
    await client.evaluate(() => sampleCursor("blank"));
    assert(await cursor.isHidden());
    console.log("4K cursor sizing, local drag, shape changes, host position and overrides OK");
  } finally { await client.close(); }
};
