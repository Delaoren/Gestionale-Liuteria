/**
 * Offline QR Code Generator (Model 2, Byte Mode, ECC Level M, Versions 1..14)
 * Pure JavaScript, zero external dependencies, crisp SVG output for print & screen.
 */
(function (root) {
    "use strict";

    // ECC Level M parameters for Versions 1..14:
    // [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCW, group2Blocks, group2DataCW]
    const VERSION_M_PARAMS = {
        1:  [26,  10, 1, 16, 0, 0],
        2:  [44,  16, 1, 28, 0, 0],
        3:  [70,  26, 1, 44, 0, 0],
        4:  [100, 18, 2, 32, 0, 0],
        5:  [134, 24, 2, 43, 0, 0],
        6:  [172, 16, 4, 27, 0, 0],
        7:  [196, 18, 4, 31, 0, 0],
        8:  [242, 22, 2, 38, 2, 39],
        9:  [292, 22, 3, 36, 2, 37],
        10: [346, 26, 4, 43, 1, 44],
        11: [404, 30, 1, 50, 4, 51],
        12: [466, 22, 6, 36, 2, 37],
        13: [532, 22, 8, 37, 1, 38],
        14: [581, 24, 4, 40, 5, 41]
    };

    const ALIGNMENT_CENTERS = {
        1: [],
        2: [6, 18],
        3: [6, 22],
        4: [6, 26],
        5: [6, 30],
        6: [6, 34],
        7: [6, 22, 38],
        8: [6, 24, 42],
        9: [6, 26, 46],
        10: [6, 28, 50],
        11: [6, 30, 54],
        12: [6, 32, 58],
        13: [6, 34, 62],
        14: [6, 26, 46, 66]
    };

    // GF(256) tables with primitive polynomial 0x11d (285)
    const EXP = new Uint8Array(512);
    const LOG = new Uint8Array(256);
    (function initGF() {
        let x = 1;
        for (let i = 0; i < 255; i++) {
            EXP[i] = x;
            LOG[x] = i;
            x <<= 1;
            if (x & 0x100) x ^= 0x11d;
        }
        for (let i = 255; i < 512; i++) {
            EXP[i] = EXP[i - 255];
        }
    })();

    function gfMul(a, b) {
        if (a === 0 || b === 0) return 0;
        return EXP[LOG[a] + LOG[b]];
    }

    function rsGeneratorPoly(degree) {
        let poly = [1];
        for (let i = 0; i < degree; i++) {
            const next = new Array(poly.length + 1).fill(0);
            const factor = EXP[i];
            for (let j = 0; j < poly.length; j++) {
                next[j] ^= poly[j];
                next[j + 1] ^= gfMul(poly[j], factor);
            }
            poly = next;
        }
        return poly;
    }

    function rsComputeEC(data, ecCount) {
        const gen = rsGeneratorPoly(ecCount);
        const res = new Uint8Array(data.length + ecCount);
        res.set(data, 0);
        for (let i = 0; i < data.length; i++) {
            const coef = res[i];
            if (coef !== 0) {
                for (let j = 0; j < gen.length; j++) {
                    res[i + j] ^= gfMul(gen[j], coef);
                }
            }
        }
        return res.slice(data.length);
    }

    function encodeUtf8(str) {
        if (typeof TextEncoder !== "undefined") {
            return Array.from(new TextEncoder().encode(str));
        }
        const utf8 = unescape(encodeURIComponent(str));
        const bytes = [];
        for (let i = 0; i < utf8.length; i++) bytes.push(utf8.charCodeAt(i));
        return bytes;
    }

    function selectVersion(byteLen) {
        for (let v = 1; v <= 14; v++) {
            const p = VERSION_M_PARAMS[v];
            const totalDataCW = p[2] * p[3] + p[4] * p[5];
            const countBits = v < 10 ? 8 : 16;
            const maxBytes = Math.floor((totalDataCW * 8 - 4 - countBits) / 8);
            if (byteLen <= maxBytes) return v;
        }
        return 14;
    }

    function buildCodewords(bytes, version) {
        const p = VERSION_M_PARAMS[version];
        const ecPerBlock = p[1];
        const g1Blocks = p[2], g1DataCW = p[3];
        const g2Blocks = p[4], g2DataCW = p[5];
        const totalDataCW = g1Blocks * g1DataCW + g2Blocks * g2DataCW;
        const countBits = version < 10 ? 8 : 16;
        const maxBytes = Math.floor((totalDataCW * 8 - 4 - countBits) / 8);
        const dataBytes = bytes.slice(0, maxBytes);

        const bits = [];
        function pushBits(val, len) {
            for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
        }

        // Byte mode (0100)
        pushBits(0b0100, 4);
        pushBits(dataBytes.length, countBits);
        for (let i = 0; i < dataBytes.length; i++) pushBits(dataBytes[i], 8);

        const capBits = totalDataCW * 8;
        const term = Math.min(4, capBits - bits.length);
        pushBits(0, term);
        while (bits.length % 8 !== 0) bits.push(0);
        let padToggle = 0;
        while (bits.length < capBits) {
            pushBits(padToggle === 0 ? 0xec : 0x11, 8);
            padToggle ^= 1;
        }

        const dataCW = new Uint8Array(totalDataCW);
        for (let i = 0; i < totalDataCW; i++) {
            let b = 0;
            for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
            dataCW[i] = b;
        }

        const dataBlocks = [];
        const ecBlocks = [];
        let offset = 0;
        for (let i = 0; i < g1Blocks; i++) {
            const blk = dataCW.slice(offset, offset + g1DataCW);
            offset += g1DataCW;
            dataBlocks.push(blk);
            ecBlocks.push(rsComputeEC(blk, ecPerBlock));
        }
        for (let i = 0; i < g2Blocks; i++) {
            const blk = dataCW.slice(offset, offset + g2DataCW);
            offset += g2DataCW;
            dataBlocks.push(blk);
            ecBlocks.push(rsComputeEC(blk, ecPerBlock));
        }

        const interleaved = [];
        const maxDataLen = Math.max(g1DataCW, g2DataCW);
        for (let i = 0; i < maxDataLen; i++) {
            for (let b = 0; b < dataBlocks.length; b++) {
                if (i < dataBlocks[b].length) interleaved.push(dataBlocks[b][i]);
            }
        }
        for (let i = 0; i < ecPerBlock; i++) {
            for (let b = 0; b < ecBlocks.length; b++) {
                interleaved.push(ecBlocks[b][i]);
            }
        }

        const outBits = [];
        for (let i = 0; i < interleaved.length; i++) {
            for (let j = 7; j >= 0; j--) outBits.push((interleaved[i] >>> j) & 1);
        }
        const remBits = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3][version] || 0;
        for (let i = 0; i < remBits; i++) outBits.push(0);
        return outBits;
    }

    function createBaseMatrix(version) {
        const size = version * 4 + 17;
        const modules = Array.from({ length: size }, () => new Uint8Array(size));
        const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

        function setFunc(r, c, val) {
            if (r < 0 || c < 0 || r >= size || c >= size) return;
            modules[r][c] = val ? 1 : 0;
            isFunc[r][c] = 1;
        }

        function drawFinder(r0, c0) {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const r = r0 + dr;
                    const c = c0 + dc;
                    if (r < 0 || c < 0 || r >= size || c >= size) continue;
                    const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                    const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
                    const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
                    setFunc(r, c, inBox && (border || center));
                }
            }
        }

        drawFinder(0, 0);
        drawFinder(0, size - 7);
        drawFinder(size - 7, 0);

        for (let i = 8; i < size - 8; i++) {
            setFunc(6, i, i % 2 === 0);
            setFunc(i, 6, i % 2 === 0);
        }

        const centers = ALIGNMENT_CENTERS[version] || [];
        for (let i = 0; i < centers.length; i++) {
            for (let j = 0; j < centers.length; j++) {
                const rc = centers[i], cc = centers[j];
                if (
                    (rc <= 8 && cc <= 8) ||
                    (rc <= 8 && cc >= size - 9) ||
                    (rc >= size - 9 && cc <= 8)
                ) continue;
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        const d = Math.max(Math.abs(dr), Math.abs(dc));
                        setFunc(rc + dr, cc + dc, d === 2 || d === 0);
                    }
                }
            }
        }

        // Dark module
        setFunc(4 * version + 9, 8, 1);

        // Reserve format info areas
        for (let i = 0; i <= 8; i++) {
            if (i !== 6) {
                isFunc[8][i] = 1;
                isFunc[i][8] = 1;
            }
        }
        for (let i = size - 8; i < size; i++) {
            isFunc[8][i] = 1;
            isFunc[i][8] = 1;
        }

        // Reserve version info areas for version >= 7
        if (version >= 7) {
            for (let i = 0; i < 6; i++) {
                for (let j = 0; j < 3; j++) {
                    isFunc[i][size - 11 + j] = 1;
                    isFunc[size - 11 + j][i] = 1;
                }
            }
        }

        return { size, modules, isFunc };
    }

    function placeBits(modules, isFunc, size, bits) {
        let idx = 0;
        let upward = true;
        for (let col = size - 1; col >= 1; col -= 2) {
            if (col === 6) col = 5;
            for (let i = 0; i < size; i++) {
                const row = upward ? size - 1 - i : i;
                for (let dc = 0; dc < 2; dc++) {
                    const c = col - dc;
                    if (!isFunc[row][c]) {
                        modules[row][c] = idx < bits.length ? bits[idx++] : 0;
                    }
                }
            }
            upward = !upward;
        }
    }

    function bchFormatInfo(ecLevelBits, maskPattern) {
        const data = (ecLevelBits << 3) | maskPattern;
        let rem = data;
        for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
        return ((data << 10) | rem) ^ 0x5412;
    }

    function bchVersionInfo(version) {
        let rem = version;
        for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
        return (version << 12) | rem;
    }

    function applyFormatAndVersion(modules, size, version, maskPattern) {
        // ECC Level M = 00
        const fmt = bchFormatInfo(0b00, maskPattern);
        const coordsA = [
            [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
            [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
        ];
        const coordsB = [
            [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8],
            [size - 5, 8], [size - 6, 8], [size - 7, 8],
            [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5],
            [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]
        ];
        for (let i = 0; i < 15; i++) {
            const bit = (fmt >>> (14 - i)) & 1;
            modules[coordsA[i][0]][coordsA[i][1]] = bit;
            modules[coordsB[i][0]][coordsB[i][1]] = bit;
        }

        if (version >= 7) {
            const verBits = bchVersionInfo(version);
            for (let i = 0; i < 18; i++) {
                const bit = (verBits >>> i) & 1;
                const a = Math.floor(i / 3);
                const b = size - 11 + (i % 3);
                modules[a][b] = bit;
                modules[b][a] = bit;
            }
        }
    }

    function applyMask(modules, isFunc, size, maskPattern) {
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (isFunc[r][c]) continue;
                let inv = false;
                switch (maskPattern) {
                    case 0: inv = (r + c) % 2 === 0; break;
                    case 1: inv = r % 2 === 0; break;
                    case 2: inv = c % 3 === 0; break;
                    case 3: inv = (r + c) % 3 === 0; break;
                    case 4: inv = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; break;
                    case 5: inv = ((r * c) % 2) + ((r * c) % 3) === 0; break;
                    case 6: inv = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0; break;
                    case 7: inv = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0; break;
                }
                if (inv) modules[r][c] ^= 1;
            }
        }
    }

    function scorePenalty(modules, size) {
        let penalty = 0;
        for (let r = 0; r < size; r++) {
            let run = 1;
            for (let c = 1; c < size; c++) {
                if (modules[r][c] === modules[r][c - 1]) {
                    run++;
                    if (run === 5) penalty += 3;
                    else if (run > 5) penalty += 1;
                } else {
                    run = 1;
                }
            }
        }
        for (let c = 0; c < size; c++) {
            let run = 1;
            for (let r = 1; r < size; r++) {
                if (modules[r][c] === modules[r - 1][c]) {
                    run++;
                    if (run === 5) penalty += 3;
                    else if (run > 5) penalty += 1;
                } else {
                    run = 1;
                }
            }
        }
        for (let r = 0; r < size - 1; r++) {
            for (let c = 0; c < size - 1; c++) {
                const v = modules[r][c];
                if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
                    penalty += 3;
                }
            }
        }
        return penalty;
    }

    function generateMatrix(text) {
        const bytes = encodeUtf8(String(text || ""));
        const version = selectVersion(bytes.length);
        const bits = buildCodewords(bytes, version);

        let bestModules = null;
        let bestPenalty = Infinity;
        const size = version * 4 + 17;

        for (let mask = 0; mask < 8; mask++) {
            const base = createBaseMatrix(version);
            placeBits(base.modules, base.isFunc, base.size, bits);
            applyMask(base.modules, base.isFunc, base.size, mask);
            applyFormatAndVersion(base.modules, base.size, version, mask);
            const pen = scorePenalty(base.modules, base.size);
            if (pen < bestPenalty) {
                bestPenalty = pen;
                bestModules = base.modules;
            }
        }
        return { version, size, modules: bestModules };
    }

    function renderSvg(text, options) {
        const opts = options || {};
        const margin = typeof opts.margin === "number" ? opts.margin : 4;
        const sizePx = opts.size || 220;
        const dark = opts.dark || "#000000";
        const light = opts.light || "#ffffff";

        const qr = generateMatrix(text);
        const total = qr.size + margin * 2;
        let d = "";
        for (let r = 0; r < qr.size; r++) {
            for (let c = 0; c < qr.size; c++) {
                if (qr.modules[r][c]) {
                    d += `M${c + margin},${r + margin}h1v1h-1z`;
                }
            }
        }

        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${total}" height="${total}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
    }

    root.AtelierQRCode = {
        generateMatrix: generateMatrix,
        renderSvg: renderSvg
    };
})(typeof window !== "undefined" ? window : globalThis);
