/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { describe, expect, it } from "vitest";
import { EventType, MatrixEvent, MsgType, type IContent } from "matrix-js-sdk/src/matrix";

import {
    buildTranslationContext,
    buildTranslationPayload,
    getTranslatableContent,
    mapLanguageToTarget,
} from "./translate";

interface EventOptions {
    id: string;
    body: string;
    sender?: string;
    msgtype?: string;
    type?: string;
    ts?: number;
    redacted?: boolean;
    decryptionFailure?: boolean;
    encrypted?: boolean;
    decrypted?: boolean;
    replace?: boolean;
}

function makeEvent(options: EventOptions): MatrixEvent {
    const content: IContent = { msgtype: options.msgtype ?? MsgType.Text, body: options.body };
    const encrypted = options.encrypted ?? false;
    const decrypted = options.decrypted ?? true;
    return {
        getId: () => options.id,
        getSender: () => options.sender ?? "@alice:example.org",
        getTs: () => options.ts ?? 0,
        getType: () => options.type ?? EventType.RoomMessage,
        isEncrypted: () => encrypted,
        getClearContent: () => (encrypted && decrypted ? content : null),
        getContent: () => content,
        isRedacted: () => options.redacted ?? false,
        isDecryptionFailure: () => options.decryptionFailure ?? false,
        isRelation: () => options.replace ?? false,
    } as unknown as MatrixEvent;
}

describe("AI translation helpers", () => {
    it("maps UI language tags to BCP-47 target language", () => {
        expect(mapLanguageToTarget("zh_CN")).toBe("zh-Hans");
        expect(mapLanguageToTarget("zh_Hant")).toBe("zh-Hans");
        expect(mapLanguageToTarget("en_EN")).toBe("en");
        expect(mapLanguageToTarget("pt_BR")).toBe("pt-BR");
        expect(mapLanguageToTarget("")).toBe("zh-Hans");
    });

    it("only accepts decrypted, non-redacted text messages", () => {
        expect(getTranslatableContent(makeEvent({ id: "$1", body: "hello" }))).not.toBeNull();
        expect(getTranslatableContent(makeEvent({ id: "$2", body: "", msgtype: MsgType.Image }))).toBeNull();
        expect(
            getTranslatableContent(makeEvent({ id: "$3", body: "secret", encrypted: true, decrypted: false })),
        ).toBeNull();
        expect(getTranslatableContent(makeEvent({ id: "$4", body: "secret", encrypted: true }))).not.toBeNull();
        expect(getTranslatableContent(makeEvent({ id: "$5", body: "x", decryptionFailure: true }))).toBeNull();
        expect(getTranslatableContent(makeEvent({ id: "$6", body: "x", redacted: true }))).toBeNull();
        expect(getTranslatableContent(makeEvent({ id: "$7", body: "x", replace: true }))).toBeNull();
    });

    it("collects up to 8 prior text messages in chronological order", () => {
        const events = Array.from({ length: 10 }, (_, i) =>
            makeEvent({ id: `$${i}`, body: `msg ${i}`, sender: `@u${i}:example.org`, ts: i }),
        );
        // 插入非文本、撤回、解密失败与目标本身，均不应进入上下文
        events.push(makeEvent({ id: "$img", body: "img", msgtype: MsgType.Image, ts: 10 }));
        events.push(makeEvent({ id: "$redacted", body: "gone", redacted: true, ts: 11 }));
        events.push(makeEvent({ id: "$failed", body: "fail", decryptionFailure: true, ts: 12 }));
        const target = makeEvent({ id: "$target", body: "target", ts: 13 });
        events.push(target);

        const context = buildTranslationContext(target, events);
        expect(context).toHaveLength(8);
        expect(context.map((m) => m.body)).toEqual([
            "msg 2",
            "msg 3",
            "msg 4",
            "msg 5",
            "msg 6",
            "msg 7",
            "msg 8",
            "msg 9",
        ]);
        expect(context[0].sender).toBe("@u2:example.org");
    });

    it("builds a payload with mapped target language", () => {
        const first = makeEvent({ id: "$1", body: "hello", ts: 1 });
        const target = makeEvent({ id: "$2", body: "world", ts: 2 });
        const payload = buildTranslationPayload(target, [first, target], "en_EN");
        expect(payload).toEqual({
            target_language: "en",
            message: { event_id: "$2", sender: "@alice:example.org", body: "world" },
            context: [{ sender: "@alice:example.org", body: "hello" }],
        });
    });
});
