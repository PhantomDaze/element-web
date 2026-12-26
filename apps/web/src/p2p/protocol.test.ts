/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { describe, expect, it } from "vitest";
import { type Room } from "matrix-js-sdk/src/matrix";

import {
    getP2PPeerUserId,
    isP2PCandidatePayload,
    isP2PFileAnswerContent,
    isP2PFileCandidatesContent,
    isP2PFileCancelContent,
    isP2PFileOfferContent,
    isP2PSignalEventType,
    P2P_EVENT_ANSWER,
    P2P_EVENT_CANDIDATES,
    P2P_EVENT_CANCEL,
    P2P_EVENT_OFFER,
    P2P_PROTOCOL_VERSION,
    type P2PFileOfferEventContent,
} from "./protocol";

function validOffer(overrides: Partial<P2PFileOfferEventContent> = {}): P2PFileOfferEventContent {
    return {
        version: P2P_PROTOCOL_VERSION,
        transfer_id: "transfer-1",
        from_device_id: "DEVICE",
        file: { name: "file.txt", size: 123, mime: "text/plain", sha256: "a".repeat(64) },
        sdp: { type: "offer", sdp: "v=0" },
        ...overrides,
    };
}

describe("P2P protocol validation", () => {
    it("recognises signal event types", () => {
        for (const type of [P2P_EVENT_OFFER, P2P_EVENT_ANSWER, P2P_EVENT_CANDIDATES, P2P_EVENT_CANCEL]) {
            expect(isP2PSignalEventType(type)).toBe(true);
        }
        expect(isP2PSignalEventType("m.room.message")).toBe(false);
    });

    it("accepts valid offer/answer/candidates/cancel content", () => {
        expect(isP2PFileOfferContent(validOffer())).toBe(true);
        expect(
            isP2PFileAnswerContent({
                version: P2P_PROTOCOL_VERSION,
                transfer_id: "transfer-1",
                from_device_id: "DEVICE",
                sdp: { type: "answer", sdp: "v=0" },
            }),
        ).toBe(true);
        expect(
            isP2PFileCandidatesContent({
                version: P2P_PROTOCOL_VERSION,
                transfer_id: "transfer-1",
                from_device_id: "DEVICE",
                candidates: [{ candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 }],
            }),
        ).toBe(true);
        expect(
            isP2PFileCancelContent({
                version: P2P_PROTOCOL_VERSION,
                transfer_id: "transfer-1",
                from_device_id: "DEVICE",
                reason: "rejected",
            }),
        ).toBe(true);
    });

    it("rejects malformed offers", () => {
        expect(isP2PFileOfferContent(validOffer({ version: 2 as never }))).toBe(false);
        expect(isP2PFileOfferContent(validOffer({ transfer_id: "" }))).toBe(false);
        expect(isP2PFileOfferContent(validOffer({ transfer_id: "a".repeat(129) }))).toBe(false);
        expect(isP2PFileOfferContent(validOffer({ file: { name: "a", size: -1, mime: "text/plain" } }))).toBe(false);
        expect(
            isP2PFileOfferContent(
                validOffer({ file: { name: "a", size: Number.MAX_SAFE_INTEGER + 1, mime: "text/plain" } }),
            ),
        ).toBe(false);
        expect(
            isP2PFileOfferContent(
                validOffer({ file: { name: "a", size: 1, mime: "text/plain", sha256: "not-a-sha" } }),
            ),
        ).toBe(false);
        expect(isP2PFileOfferContent(validOffer({ sdp: { type: "offer", sdp: "" } }))).toBe(false);
    });

    it("validates ICE candidate payloads and batch limits", () => {
        expect(isP2PCandidatePayload({ candidate: "c", sdpMid: "0", sdpMLineIndex: 0 })).toBe(true);
        expect(isP2PCandidatePayload({ candidate: "c", sdpMid: null, sdpMLineIndex: null })).toBe(false);
        expect(
            isP2PCandidatePayload({
                candidate: "c",
                sdpMid: "0",
                sdpMLineIndex: 0,
                usernameFragment: "a".repeat(300),
            }),
        ).toBe(false);
        expect(
            isP2PFileCandidatesContent({
                version: P2P_PROTOCOL_VERSION,
                transfer_id: "transfer-1",
                from_device_id: "DEVICE",
                candidates: Array.from({ length: 257 }, () => ({
                    candidate: "c",
                    sdpMid: "0",
                    sdpMLineIndex: 0,
                })),
            }),
        ).toBe(false);
    });
});

describe("getP2PPeerUserId", () => {
    function room(overrides: Partial<Record<string, unknown>> = {}): Room {
        return {
            hasEncryptionStateEvent: () => true,
            getJoinedMemberCount: () => 2,
            client: { getSafeUserId: () => "@me:example.org" },
            getJoinedMembers: () => [{ userId: "@me:example.org" }, { userId: "@peer:example.org" }],
            ...overrides,
        } as unknown as Room;
    }

    it("returns the peer for an encrypted 1:1 room", () => {
        expect(getP2PPeerUserId(room())).toBe("@peer:example.org");
    });

    it("rejects unencrypted, group, or missing rooms", () => {
        expect(getP2PPeerUserId(null)).toBeNull();
        expect(getP2PPeerUserId(room({ hasEncryptionStateEvent: () => false }))).toBeNull();
        expect(getP2PPeerUserId(room({ getJoinedMemberCount: () => 3 }))).toBeNull();
    });
});
