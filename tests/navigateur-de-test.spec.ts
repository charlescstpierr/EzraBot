import { test, expect } from "@playwright/test";

// SwiftShader emulates the GPU on the processor. When it also composes every frame, the suite runs out of time on the
// CI runner (#214). WebGL keeps SwiftShader.
test("le navigateur des tests compose les pages sans SwiftShader et garde WebGL", async ({
  browser,
  page,
}) => {
  const cdp = await browser.newBrowserCDPSession();
  const { gpu } = await cdp.send("SystemInfo.getInfo");
  expect(gpu.featureStatus?.gpu_compositing).toBe("disabled_software");

  await page.setContent("<canvas width=4 height=4></canvas>");
  const pixel = await page.evaluate(() => {
    const gl = document.querySelector("canvas")!.getContext("webgl2");
    if (!gl) return null;
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const out = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return [...out];
  });
  expect(pixel).toEqual([255, 0, 0, 255]);
});
