// A generated sticker sheet can have staggered rows or columns. Split along
// the clearest central gap, then find the second gap separately in each half.
import { loadSharp } from './imageconv.js';

export async function splitStickerSheet(bytes) {
	const sharp = await loadSharp();
	if (!sharp) throw new Error('缺少 sharp，无法分割贴纸');
	const { data, info: { width, height } } = await sharp(bytes, { limitInputPixels: 20_000_000 })
		.rotate().resize(1536, 1536, { fit: 'inside', withoutEnlargement: true })
		.flatten({ background: 'white' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
	const invalid = () => new Error('没有识别到四枚留白分隔的贴纸');
	if (Math.min(width, height) < 256) throw invalid();
	function inspect(x0, y0, x1, y1) {
		const cols = new Uint16Array(x1 - x0), rows = new Uint16Array(y1 - y0);
		let ink = 0;
		for (let y = y0; y < y1; y++) {
			for (let x = x0; x < x1; x++) {
				const i = (y * width + x) * 3;
				if (Math.min(data[i], data[i + 1], data[i + 2]) >= 243) continue;
				cols[x - x0]++;
				rows[y - y0]++;
				ink++;
			}
		}
		return { cols, rows, ink };
	}
	function gap(counts) {
		const n = counts.length;
		let start = -1, best = { span: 0 };
		for (let i = Math.floor(n * 0.34); i <= n * 0.66; i++) {
			if (counts[i]) { start = -1; continue; }
			if (start < 0) start = i;
			const span = i - start + 1;
			if (span >= 2 && span > best.span) best = { span, cut: Math.floor((start + i + 1) / 2) };
		}
		return best;
	}
	const { cols, rows } = inspect(0, 0, width, height);
	const x = gap(cols), y = gap(rows);
	const boxes = [];
	if (x.span / width > y.span / height) {
		for (const [i, [left, right]] of [[0, x.cut], [x.cut, width]].entries()) {
			const { cut } = gap(inspect(left, 0, right, height).rows);
			if (!cut) throw invalid();
			boxes[i] = [left, 0, right, cut];
			boxes[i + 2] = [left, cut, right, height];
		}
	} else if (y.cut) {
		for (const [top, bottom] of [[0, y.cut], [y.cut, height]]) {
			const { cut } = gap(inspect(0, top, width, bottom).cols);
			if (!cut) throw invalid();
			boxes.push([0, top, cut, bottom], [cut, top, width, bottom]);
		}
	} else throw invalid();

	return Promise.all(boxes.map(async ([left, top, right, bottom]) => {
		const cell = inspect(left, top, right, bottom);
		if (cell.ink < cell.rows.length * cell.cols.length * 0.04) throw invalid();
		const x0 = cell.cols.findIndex(Boolean), y0 = cell.rows.findIndex(Boolean);
		const w = cell.cols.findLastIndex(Boolean) - x0 + 1;
		const h = cell.rows.findLastIndex(Boolean) - y0 + 1;
		if (w < cell.cols.length * 0.32 || h < cell.rows.length * 0.32) throw invalid();
		return sharp(data, { raw: { width, height, channels: 3 } })
			.extract({ left: left + x0, top: top + y0, width: w, height: h })
			.resize(480, 480, { fit: 'contain', background: 'white' })
			.extend({ top: 16, bottom: 16, left: 16, right: 16, background: 'white' }).png().toBuffer();
	}));
}
