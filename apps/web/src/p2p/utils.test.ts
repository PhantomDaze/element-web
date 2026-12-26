/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { describe, expect, it } from "vitest";

import { computeSha256Hex, concatChunks, generateTransferId, sanitizeDownloadFileName } from "./utils";

describe("P2P utils", () => {
    it("generates UUID v4 transfer IDs", () => {
        expect(generateTransferId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    });

    it("computes SHA-256 hex", async () => {
        const digest = await computeSha256Hex(new TextEncoder().encode("abc"));
        expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    });

    it("concatenates chunks in order", () => {
        const first = new Uint8Array([1, 2]).buffer;
        const second = new Uint8Array([3]).buffer;
        expect(Array.from(concatChunks([first, second], 3))).toEqual([1, 2, 3]);
    });

    it("sanitizes untrusted download file names", () => {
        expect(sanitizeDownloadFileName("../../etc/passwd")).toBe("passwd");
        expect(sanitizeDownloadFileName("ab\nc.txt")).toBe("ab_c.txt");
        expect(sanitizeDownloadFileName("")).toBe("download");
        expect(sanitizeDownloadFileName("a".repeat(300))).toHaveLength(255);
    });
});
