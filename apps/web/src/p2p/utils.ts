/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

/** 生成传输 ID（UUID v4），在 crypto.randomUUID 不可用时回退到手写实现 */
export function generateTransferId(): string {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
        try {
            return cryptoObj.randomUUID();
        } catch {
            // 忽略并继续使用回退实现
        }
    }

    if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
        const bytes = new Uint8Array(16);
        cryptoObj.getRandomValues(bytes);
        // 按 RFC 4122 设置版本与变体位
        bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
        bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }

    return `p2p-${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

/** 计算 SHA-256 十六进制摘要；WebCrypto 不可用时返回 null */
export async function computeSha256Hex(data: ArrayBuffer | Uint8Array): Promise<string | null> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    try {
        const digest = await subtle.digest("SHA-256", data as BufferSource);
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    } catch {
        return null;
    }
}

/** 将按序到达的 ArrayBuffer 分块拼接为一个连续的 Uint8Array */
export function concatChunks(chunks: ArrayBuffer[], totalSize: number): Uint8Array {
    const result = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of chunks) {
        const view = new Uint8Array(chunk);
        result.set(view, offset);
        offset += view.byteLength;
    }
    return result;
}

/** 清理对端提供的文件名，去掉路径与控制字符并限制长度 */
export function sanitizeDownloadFileName(fileName: string): string {
    const base = (fileName || "download").split(/[\\/]/).pop() ?? "download";
    const cleaned = Array.from(base, (ch) => {
        const code = ch.charCodeAt(0);
        return code < 32 || code === 127 ? "_" : ch;
    })
        .join("")
        .trim()
        .slice(0, 255);
    return cleaned || "download";
}

/** 通过临时 <a download> 触发浏览器下载，并在随后撤销 Blob URL */
export function triggerFileDownload(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = sanitizeDownloadFileName(fileName);
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    try {
        anchor.click();
    } finally {
        anchor.remove();
        // 延迟撤销，避免部分浏览器尚未开始读取 Blob 时 URL 已失效；最终仍会清理
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
}
