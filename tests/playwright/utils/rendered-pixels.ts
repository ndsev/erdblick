import type {Page} from '@playwright/test';

/** WebKit may discard an idle frame before Playwright reads the canvas. Install before navigation. */
export async function preserveWebKitDrawingBuffer(page: Page, browserName: string): Promise<void> {
    if (browserName !== 'webkit') return;
    await page.addInitScript(() => {
        const canvas = HTMLCanvasElement.prototype;
        canvas.getContext = new Proxy(canvas.getContext, {
            apply(getContext, element, args) {
                if (args[0] === 'webgl2') {
                    args[1] = {...args[1], preserveDrawingBuffer: true};
                }
                return Reflect.apply(getContext, element, args);
            }
        });
    });
}

/** Count actual canvas screenshot colors, including the final GPU composition. */
export async function countRenderedColors(page: Page, view: number, colors: number[][]): Promise<number[]> {
    const clip = (await page.getByTestId(`mapViewContainer-${view}`).locator('canvas').first().boundingBox())!;
    // The dock can overlap the canvas rectangle. Its color pickers are UI pixels,
    // not map highlights, so only sample the unobscured map area.
    const dock = page.getByTestId('inspection-container');
    if (await dock.isVisible()) {
        const bounds = (await dock.boundingBox())!;
        if (bounds.x > clip.x && bounds.x < clip.x + clip.width) clip.width = bounds.x - clip.x;
    }
    const png = (await page.screenshot({clip})).toString('base64');
    return page.evaluate(async ({png, colors}) => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        bitmap.close();
        return colors.map(color => {
            let count = 0;
            for (let i = 0; i < pixels.length; i += 4) {
                if (color.every((channel, index) => Math.abs(pixels[i + index] - channel) < 5)) count++;
            }
            return count;
        });
    }, {png, colors});
}
