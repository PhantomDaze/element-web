/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { describe, expect, it } from "vitest";
import { MatrixEvent, MsgType } from "matrix-js-sdk/src/matrix";

import { normalizeOCRImageMimeType, resolveOCRImageMimeType, uint8ArrayToBase64 } from "./ocr";

function imageEvent(mimetype?: string): MatrixEvent {
    return {
        getContent: () => ({ msgtype: MsgType.Image, body: "photo", info: mimetype ? { mimetype } : undefined }),
    } as unknown as MatrixEvent;
}

describe("AI OCR helpers", () => {
    it("normalizes and infers image MIME types", () => {
        expect(normalizeOCRImageMimeType("image/jpg")).toBe("image/jpeg");
        expect(normalizeOCRImageMimeType("text/plain")).toBeNull();
        const blob = new Blob(["x"], { type: "image/png" });
        expect(resolveOCRImageMimeType(blob, imageEvent("image/webp"), null, "x.png")).toBe("image/webp");
        expect(resolveOCRImageMimeType(blob, undefined, null, "x.png")).toBe("image/png");
        expect(resolveOCRImageMimeType(new Blob(["x"]), undefined, "https://example.org/a.JPG?x=1")).toBe("image/jpeg");
        expect(resolveOCRImageMimeType(new Blob(["x"]), undefined, null, "unknown")).toBe("image/jpeg");
    });

    it("encodes bytes to standard base64", () => {
        expect(uint8ArrayToBase64(new Uint8Array([104, 105]))).toBe("aGk=");
        expect(uint8ArrayToBase64(new Uint8Array())).toBe("");
    });
});
