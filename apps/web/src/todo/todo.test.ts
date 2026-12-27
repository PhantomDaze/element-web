/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import { afterEach, describe, expect, it, vi } from "vitest";
import {
    ClientPrefix,
    EventType,
    MatrixError,
    Method,
    MsgType,
    RelationType,
    type IContent,
    type MatrixClient,
    type MatrixEvent,
} from "matrix-js-sdk/src/matrix";

import { MatrixClientPeg } from "../MatrixClientPeg";
import {
    TODO_ASSIGN_PATH,
    TODO_CONTEXT_PATH,
    TODO_TITLE_MAX_LENGTH,
    TodoError,
    assignTodo,
    buildDefaultTodoTitle,
    buildTodoAssignRequest,
    extractTodoSource,
    fetchTodoContext,
    filterTodoTargets,
    isTodoAssignableEvent,
    normalizeTodoContext,
    normalizeTodoError,
    parseLocalDueAt,
    resolveDefaultGroupId,
    type TodoErrorKind,
    type TodoGroup,
    type TodoTarget,
} from "./todo";

type AuthedRequest = (
    method: Method,
    path: string,
    queryParams: Record<string, unknown>,
    body?: unknown,
    opts?: unknown,
) => Promise<unknown>;

function createMockClient(authedRequest: AuthedRequest): MatrixClient {
    return { http: { authedRequest } } as unknown as MatrixClient;
}

function getThrown(fn: () => unknown): unknown {
    try {
        fn();
    } catch (error) {
        return error;
    }
    throw new Error("Expected function to throw");
}

function expectTodoError(fn: () => unknown, kind: TodoErrorKind): TodoError {
    const caught = getThrown(fn);
    expect(caught).toBeInstanceOf(TodoError);
    expect((caught as TodoError).kind).toBe(kind);
    return caught as TodoError;
}

interface EventOptions {
    id?: string | null;
    body?: string;
    rawBody?: unknown;
    msgtype?: string;
    type?: string;
    redacted?: boolean;
    decryptionFailure?: boolean;
    encrypted?: boolean;
    decrypted?: boolean;
    replace?: boolean;
    /** 模拟原事件被 m.replace 编辑后 getContent() 返回的新正文。 */
    editedBody?: string;
}

function makeEvent(options: EventOptions): MatrixEvent {
    const encrypted = options.encrypted ?? false;
    const decrypted = options.decrypted ?? true;
    const msgtype = options.msgtype ?? MsgType.Text;
    const content = {
        msgtype,
        body: (options.rawBody ?? options.body ?? "") as string,
    } as IContent;
    const clearContent = {
        msgtype,
        body: options.body ?? "",
    } as IContent;
    const editedContent =
        options.editedBody !== undefined
            ? ({
                  msgtype,
                  body: options.editedBody,
              } as IContent)
            : null;
    const currentContent = editedContent ?? (encrypted ? clearContent : content);

    return {
        getId: () => (options.id === undefined ? "$evt" : options.id),
        getType: () => options.type ?? EventType.RoomMessage,
        isEncrypted: () => encrypted,
        getClearContent: () => (encrypted && decrypted ? clearContent : null),
        getContent: () => (encrypted && !decrypted ? content : currentContent),
        isRedacted: () => options.redacted ?? false,
        isDecryptionFailure: () => options.decryptionFailure ?? false,
        // 只有真正传入 m.replace 时才视为编辑事件，防止实现漏传参数也能蒙混通过
        isRelation: vi.fn((relType?: string) => (options.replace ?? false) && relType === RelationType.Replace),
    } as unknown as MatrixEvent;
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("parseLocalDueAt", () => {
    it("treats empty or whitespace input as no due time", () => {
        expect(parseLocalDueAt("")).toEqual({ valid: true });
        expect(parseLocalDueAt("   ")).toEqual({ valid: true });
    });

    it("converts local datetime to UTC ISO using local Date semantics", () => {
        expect(parseLocalDueAt("2026-12-28T12:30")).toEqual({
            valid: true,
            iso: new Date(2026, 11, 28, 12, 30, 0, 0).toISOString(),
        });
        expect(parseLocalDueAt("2026-12-28T23:59")).toEqual({
            valid: true,
            iso: new Date(2026, 11, 28, 23, 59, 0, 0).toISOString(),
        });
        expect(parseLocalDueAt("2026-01-01T00:00")).toEqual({
            valid: true,
            iso: new Date(2026, 0, 1, 0, 0, 0, 0).toISOString(),
        });
        expect(parseLocalDueAt("2024-02-29T10:15")).toEqual({
            valid: true,
            iso: new Date(2024, 1, 29, 10, 15, 0, 0).toISOString(),
        });
    });

    it("supports optional seconds and 1-3 digit milliseconds", () => {
        expect(parseLocalDueAt("2026-12-28T12:30:05")).toEqual({
            valid: true,
            iso: new Date(2026, 11, 28, 12, 30, 5, 0).toISOString(),
        });
        expect(parseLocalDueAt("2026-12-28T12:30:05.5")).toEqual({
            valid: true,
            iso: new Date(2026, 11, 28, 12, 30, 5, 500).toISOString(),
        });
        expect(parseLocalDueAt("2026-12-28T12:30:05.05")).toEqual({
            valid: true,
            iso: new Date(2026, 11, 28, 12, 30, 5, 50).toISOString(),
        });
        expect(parseLocalDueAt("2026-12-28T12:30:05.123")).toEqual({
            valid: true,
            iso: new Date(2026, 11, 28, 12, 30, 5, 123).toISOString(),
        });
    });

    it("keeps years 0-99 instead of mapping them to 1900-1999", () => {
        const expected = new Date(2050, 5, 15, 12, 30, 0, 0);
        expected.setFullYear(50);
        expect(parseLocalDueAt("0050-06-15T12:30")).toEqual({ valid: true, iso: expected.toISOString() });
    });

    it("matches local Date semantics across the year and rejects DST-skipped times when applicable", () => {
        for (const month of [0, 3, 6, 9]) {
            const expected = new Date(2026, month, 15, 12, 0, 0, 0).toISOString();
            expect(parseLocalDueAt(`2026-${String(month + 1).padStart(2, "0")}-15T12:00`)).toEqual({
                valid: true,
                iso: expected,
            });
        }
        // 在采用夏令时的时区中，2026-03-08 02:30 会被本地时间顺延，解析应判为非法
        if (new Date(2026, 2, 8, 2, 30, 0, 0).getHours() !== 2) {
            expect(parseLocalDueAt("2026-03-08T02:30")).toEqual({ valid: false });
        }
    });

    it("rejects malformed input and overflowing calendar fields", () => {
        const invalidInputs = [
            "not-a-date",
            "2026-12-28",
            "2026-12-28 12:30",
            "2026/12/28 12:30",
            "2026-12-28T12",
            "2026-12-28T12:30:00.1234",
            "2026-12-28T12:30:00.abc",
            "2026-02-30T10:00",
            "2025-02-29T10:00",
            "2026-04-31T10:00",
            "2026-00-10T10:00",
            "2026-13-01T10:00",
            "2026-12-00T10:00",
            "2026-12-32T10:00",
            "2026-12-28T24:00",
            "2026-12-28T12:60",
            "2026-12-28T12:30:60",
        ];
        for (const input of invalidInputs) {
            expect(parseLocalDueAt(input)).toEqual({ valid: false });
        }
    });
});

describe("normalizeTodoContext", () => {
    it("returns the unlinked shape when linked is false", () => {
        expect(normalizeTodoContext({ linked: false, username: "ignored", groups: [{}], targets: [{}] })).toEqual({
            linked: false,
            username: null,
            groups: [],
            targets: [],
        });
    });

    it("rejects non-object payloads and non-boolean linked flag", () => {
        for (const raw of [null, undefined, "text", 42, [], {}, { linked: "true" }, { linked: 1 }]) {
            expectTodoError(() => normalizeTodoContext(raw), "invalid_response");
        }
    });

    it("normalizes valid groups and targets and filters invalid entries", () => {
        const raw = {
            linked: true,
            username: "alice",
            groups: [
                { id: "default", name: "默认", role: "admin" },
                null,
                "bad",
                { id: 1, name: "数字 id" },
                { id: "", name: "空 id" },
                { id: "no-name" },
                { id: "ops", name: "运维" },
            ],
            targets: [
                // 契约示例中的数字形式
                { group_id: "default", user_id: 2, username: "bob", matrix_user_id: "@bob:server" },
                // 实际服务端返回的字符串形式
                { group_id: "default", user_id: "user-carol", username: "carol", matrix_user_id: "@carol:server" },
                { group_id: "default", user_id: "2", username: "eve" },
                { group_id: "default", username: "frank" },
                null,
                { username: "no-group" },
                { group_id: "default", username: "" },
                { group_id: 1, username: "bad-group" },
                // 非法 user_id 只丢弃该字段，不影响目标本身
                { group_id: "default", username: "dave", user_id: "", matrix_user_id: 3 },
                { group_id: "default", username: "erin", user_id: "   " },
                { group_id: "default", username: "gina", user_id: true },
                { group_id: "default", username: "henry", user_id: Number.NaN },
                { group_id: "default", username: "ivan", user_id: Number.POSITIVE_INFINITY },
            ],
        };
        expect(normalizeTodoContext(raw)).toEqual({
            linked: true,
            username: "alice",
            groups: [
                { id: "default", name: "默认", role: "admin" },
                { id: "ops", name: "运维" },
            ],
            targets: [
                { group_id: "default", user_id: 2, username: "bob", matrix_user_id: "@bob:server" },
                {
                    group_id: "default",
                    user_id: "user-carol",
                    username: "carol",
                    matrix_user_id: "@carol:server",
                },
                { group_id: "default", user_id: "2", username: "eve" },
                { group_id: "default", username: "frank" },
                { group_id: "default", username: "dave" },
                { group_id: "default", username: "erin" },
                { group_id: "default", username: "gina" },
                { group_id: "default", username: "henry" },
                { group_id: "default", username: "ivan" },
            ],
        });
    });

    it("falls back to null username and empty arrays for missing optional data", () => {
        expect(normalizeTodoContext({ linked: true, username: 123 })).toEqual({
            linked: true,
            username: null,
            groups: [],
            targets: [],
        });
        expect(normalizeTodoContext({ linked: true, groups: "bad", targets: {} })).toEqual({
            linked: true,
            username: null,
            groups: [],
            targets: [],
        });
    });
});

describe("group and target helpers", () => {
    const groups: TodoGroup[] = [
        { id: "default", name: "默认" },
        { id: "ops", name: "运维" },
    ];
    const targets: TodoTarget[] = [
        { group_id: "default", username: "bob", user_id: "user-bob" },
        { group_id: "ops", username: "carol" },
        { group_id: "default", username: "dave" },
    ];

    it("resolves the first group id as default", () => {
        expect(resolveDefaultGroupId(groups)).toBe("default");
        expect(resolveDefaultGroupId([])).toBe("");
    });

    it("filters targets strictly by group id", () => {
        expect(filterTodoTargets(targets, "default").map((target) => target.username)).toEqual(["bob", "dave"]);
        expect(filterTodoTargets(targets, "ops").map((target) => target.username)).toEqual(["carol"]);
        expect(filterTodoTargets(targets, "unknown")).toEqual([]);
        expect(filterTodoTargets(targets, " default ")).toEqual([]);
        expect(filterTodoTargets(targets, "")).toEqual([]);
        expect(filterTodoTargets(targets, "   ")).toEqual([]);
    });
});

describe("buildDefaultTodoTitle", () => {
    it("uses the first non-empty line and trims it", () => {
        expect(buildDefaultTodoTitle("  \n\t\n  第一行标题  \n第二行")).toBe("第一行标题");
        expect(buildDefaultTodoTitle("单行内容")).toBe("单行内容");
        expect(buildDefaultTodoTitle("第一行\r\n第二行")).toBe("第一行");
    });

    it("returns an empty string for empty or whitespace-only input", () => {
        expect(buildDefaultTodoTitle("")).toBe("");
        expect(buildDefaultTodoTitle("  \n\t ")).toBe("");
    });

    it("truncates by Unicode code points without splitting surrogate pairs", () => {
        const emoji = "😀".repeat(130);
        const title = buildDefaultTodoTitle(emoji);
        expect(title).toBe("😀".repeat(TODO_TITLE_MAX_LENGTH));
        expect(title).toHaveLength(TODO_TITLE_MAX_LENGTH * 2);
        const points = Array.from(title);
        expect(points[points.length - 1]).toBe("😀");

        expect(buildDefaultTodoTitle("abcdef", 3)).toBe("abc");
        expect(buildDefaultTodoTitle("一二三四五", 3)).toBe("一二三");
        expect(buildDefaultTodoTitle("abc", 0)).toBe("");
    });
});

describe("extractTodoSource and isTodoAssignableEvent", () => {
    it("extracts text, emote and notice messages", () => {
        for (const msgtype of [MsgType.Text, MsgType.Emote, MsgType.Notice]) {
            const event = makeEvent({ id: "$1", body: "  hello  ", msgtype });
            expect(extractTodoSource(event)).toEqual({ eventId: "$1", body: "  hello  " });
            expect(isTodoAssignableEvent(event)).toBe(true);
        }
    });

    it("returns an empty event id when the event has no id", () => {
        expect(extractTodoSource(makeEvent({ id: null, body: "hello" }))).toEqual({
            eventId: "",
            body: "hello",
        });
    });

    it("rejects empty events, non-text msgtypes and empty bodies", () => {
        expect(extractTodoSource(null)).toBeNull();
        expect(extractTodoSource(undefined)).toBeNull();
        expect(isTodoAssignableEvent(null)).toBe(false);
        expect(extractTodoSource(makeEvent({ body: "" }))).toBeNull();
        expect(extractTodoSource(makeEvent({ body: "   \n " }))).toBeNull();
        expect(extractTodoSource(makeEvent({ rawBody: 123 }))).toBeNull();
        expect(extractTodoSource(makeEvent({ body: "photo", msgtype: MsgType.Image }))).toBeNull();
        expect(extractTodoSource(makeEvent({ body: "file", msgtype: MsgType.File }))).toBeNull();
        expect(isTodoAssignableEvent(makeEvent({ body: "photo", msgtype: MsgType.Image }))).toBe(false);
    });

    it("rejects non-message events, redacted events, decryption failures and edit replacements", () => {
        expect(extractTodoSource(makeEvent({ body: "topic", type: EventType.RoomTopic }))).toBeNull();
        expect(extractTodoSource(makeEvent({ body: "gone", redacted: true }))).toBeNull();
        expect(extractTodoSource(makeEvent({ body: "fail", decryptionFailure: true }))).toBeNull();
        const editEvent = makeEvent({ body: "edit", replace: true });
        expect(extractTodoSource(editEvent)).toBeNull();
        expect(editEvent.isRelation).toHaveBeenCalledWith(RelationType.Replace);
        expect(isTodoAssignableEvent(makeEvent({ body: "edit", replace: true }))).toBe(false);
    });

    it("uses clear content for decrypted events and rejects undecrypted ones", () => {
        const decrypted = makeEvent({ id: "$enc", body: "明文内容", rawBody: "ciphertext", encrypted: true });
        expect(extractTodoSource(decrypted)).toEqual({ eventId: "$enc", body: "明文内容" });

        const undecrypted = makeEvent({ id: "$enc2", body: "明文内容", encrypted: true, decrypted: false });
        expect(extractTodoSource(undecrypted)).toBeNull();
        expect(isTodoAssignableEvent(undecrypted)).toBe(false);
    });

    it("uses edited content for both plaintext and encrypted events", () => {
        expect(extractTodoSource(makeEvent({ id: "$plain", body: "旧内容", editedBody: "新内容" }))).toEqual({
            eventId: "$plain",
            body: "新内容",
        });
        const encryptedEdited = makeEvent({
            id: "$enc",
            body: "旧内容",
            rawBody: "ciphertext",
            editedBody: "新内容",
            encrypted: true,
            decrypted: true,
        });
        expect(extractTodoSource(encryptedEdited)).toEqual({ eventId: "$enc", body: "新内容" });
        const undecryptedEdited = makeEvent({
            id: "$enc2",
            body: "旧内容",
            editedBody: "新内容",
            encrypted: true,
            decrypted: false,
        });
        expect(extractTodoSource(undecryptedEdited)).toBeNull();
    });
});

describe("buildTodoAssignRequest", () => {
    it("trims required fields, preserves content and carries optional fields when present", () => {
        const request = buildTodoAssignRequest({
            title: "  写周报  ",
            content: "  第一行\n第二行  ",
            groupId: " default ",
            assignedTo: " bob ",
            dueAtInput: "2026-12-28T12:30",
        });
        expect(request).toEqual({
            title: "写周报",
            content: "  第一行\n第二行  ",
            assigned_to: "bob",
            group_id: "default",
            due_at: new Date(2026, 11, 28, 12, 30, 0, 0).toISOString(),
        });
    });

    it("omits group_id and due_at when they are empty", () => {
        const request = buildTodoAssignRequest({
            title: "任务",
            content: "内容",
            groupId: "   ",
            assignedTo: "bob",
            dueAtInput: "",
        });
        expect(request).toEqual({ title: "任务", content: "内容", assigned_to: "bob" });
        expect("group_id" in request).toBe(false);
        expect("due_at" in request).toBe(false);
    });

    it("rejects empty title, empty assignee and invalid due time", () => {
        const base = { title: "任务", content: "内容", groupId: "default", assignedTo: "bob", dueAtInput: "" };
        expect(expectTodoError(() => buildTodoAssignRequest({ ...base, title: "   " }), "invalid_input").field).toBe(
            "title",
        );
        expect(
            expectTodoError(() => buildTodoAssignRequest({ ...base, assignedTo: " \t " }), "invalid_input").field,
        ).toBe("assignee");
        expect(
            expectTodoError(() => buildTodoAssignRequest({ ...base, dueAtInput: "2026-02-30T10:00" }), "invalid_input")
                .field,
        ).toBe("due");
        expect(
            expectTodoError(() => buildTodoAssignRequest({ ...base, dueAtInput: "not-a-date" }), "invalid_input").field,
        ).toBe("due");
    });
});

describe("normalizeTodoError", () => {
    it("returns TodoError instances unchanged", () => {
        const original = new TodoError("invalid_input", "bad input", "detail", 400);
        expect(normalizeTodoError(original)).toBe(original);
    });

    it("maps disabled 404 and route-missing errors to not_enabled", () => {
        const disabled = new MatrixError({ errcode: "M_NOT_FOUND", error: "Todo 集成未启用" }, 404);
        expect(normalizeTodoError(disabled)).toMatchObject({
            kind: "not_enabled",
            detail: "Todo 集成未启用",
            httpStatus: 404,
        });
        expect(normalizeTodoError({ errcode: "M_UNRECOGNIZED", error: "Unrecognized request" })).toMatchObject({
            kind: "not_enabled",
            detail: "Unrecognized request",
        });
        expect(normalizeTodoError({ errcode: "M_NOT_FOUND" })).toMatchObject({
            kind: "not_enabled",
            httpStatus: undefined,
        });
        expect(normalizeTodoError({ httpStatus: 404 })).toMatchObject({
            kind: "not_enabled",
            httpStatus: 404,
        });
    });

    it("keeps upstream 404 and M_NOT_FOUND details as failed", () => {
        const upstream = new MatrixError({ errcode: "M_NOT_FOUND", error: "Todo 资源不存在" }, 404);
        expect(normalizeTodoError(upstream)).toMatchObject({
            kind: "failed",
            detail: "Todo 资源不存在",
            httpStatus: 404,
        });
        const userNotFound = new MatrixError({ errcode: "M_NOT_FOUND", error: "User not found" }, 404);
        expect(normalizeTodoError(userNotFound)).toMatchObject({
            kind: "failed",
            detail: "User not found",
            httpStatus: 404,
        });
    });

    it("maps 401/403 and token/permission errcodes to unauthorized with detail preserved", () => {
        const forbidden = new MatrixError({ errcode: "M_FORBIDDEN", error: "forbidden" }, 403);
        expect(normalizeTodoError(forbidden)).toMatchObject({
            kind: "unauthorized",
            detail: "forbidden",
            httpStatus: 403,
        });
        const notLinked = new MatrixError({ errcode: "M_FORBIDDEN", error: "Matrix 用户尚未绑定 todo 账号" }, 403);
        expect(normalizeTodoError(notLinked)).toMatchObject({
            kind: "unauthorized",
            detail: "Matrix 用户尚未绑定 todo 账号",
            httpStatus: 403,
        });
        expect(
            normalizeTodoError({ errcode: "M_FORBIDDEN", error: "Only group admins can assign todos" }),
        ).toMatchObject({
            kind: "unauthorized",
            detail: "Only group admins can assign todos",
        });
        expect(normalizeTodoError({ errcode: "M_UNKNOWN_TOKEN", error: "token expired" })).toMatchObject({
            kind: "unauthorized",
            detail: "token expired",
        });
        expect(normalizeTodoError({ errcode: "M_MISSING_TOKEN", error: "Missing access token" })).toMatchObject({
            kind: "unauthorized",
            detail: "Missing access token",
        });
        expect(normalizeTodoError({ httpStatus: 401, error: "unauthorized" })).toMatchObject({
            kind: "unauthorized",
            httpStatus: 401,
            detail: "unauthorized",
        });
    });

    it("maps other errors to failed with detail and preserved status", () => {
        expect(normalizeTodoError({ errcode: "M_UNKNOWN", error: "server boom", httpStatus: 500 })).toMatchObject({
            kind: "failed",
            detail: "server boom",
            httpStatus: 500,
        });
        expect(
            normalizeTodoError(new MatrixError({ errcode: "M_INVALID_PARAM", error: "title 不能为空" }, 400)),
        ).toMatchObject({
            kind: "failed",
            detail: "title 不能为空",
            httpStatus: 400,
        });
        expect(
            normalizeTodoError({ errcode: "M_UNKNOWN", error: "Todo 集成配置错误：缺少地址", httpStatus: 503 }),
        ).toMatchObject({
            kind: "failed",
            detail: "Todo 集成配置错误：缺少地址",
            httpStatus: 503,
        });
        expect(
            normalizeTodoError(new MatrixError({ errcode: "M_UNKNOWN", error: "无法访问 Todo 服务：超时" }, 502)),
        ).toMatchObject({
            kind: "failed",
            detail: "无法访问 Todo 服务：超时",
            httpStatus: 502,
        });
        expect(normalizeTodoError(new Error("network down"))).toMatchObject({
            kind: "failed",
            detail: "network down",
            httpStatus: undefined,
        });
        expect(normalizeTodoError("oops")).toMatchObject({ kind: "failed", detail: "oops" });
        expect(normalizeTodoError({ message: "object message" })).toMatchObject({
            kind: "failed",
            detail: "object message",
        });
    });
});

describe("fetchTodoContext", () => {
    it("calls GET with unstable prefix and abort signal, then normalizes the response", async () => {
        const signal = new AbortController().signal;
        const authedRequest = vi.fn(async () => ({
            linked: true,
            username: "alice",
            groups: [{ id: "default", name: "默认", role: "admin" }],
            targets: [{ group_id: "default", user_id: 2, username: "bob", matrix_user_id: "@bob:server" }],
        }));
        const client = createMockClient(authedRequest);

        const context = await fetchTodoContext({ client, signal });

        expect(authedRequest).toHaveBeenCalledWith(Method.Get, TODO_CONTEXT_PATH, {}, undefined, {
            prefix: ClientPrefix.Unstable,
            abortSignal: signal,
        });
        expect(context).toEqual({
            linked: true,
            username: "alice",
            groups: [{ id: "default", name: "默认", role: "admin" }],
            targets: [{ group_id: "default", user_id: 2, username: "bob", matrix_user_id: "@bob:server" }],
        });
    });

    it("uses the current Matrix client by default", async () => {
        const authedRequest = vi.fn(async () => ({ linked: true, username: "alice", groups: [], targets: [] }));
        vi.spyOn(MatrixClientPeg, "get").mockReturnValue(createMockClient(authedRequest));

        await expect(fetchTodoContext()).resolves.toEqual({
            linked: true,
            username: "alice",
            groups: [],
            targets: [],
        });
        expect(authedRequest).toHaveBeenCalledWith(Method.Get, TODO_CONTEXT_PATH, {}, undefined, {
            prefix: ClientPrefix.Unstable,
            abortSignal: undefined,
        });
    });

    it("throws failed when no Matrix client is available", async () => {
        vi.spyOn(MatrixClientPeg, "get").mockReturnValue(null);
        await expect(fetchTodoContext()).rejects.toMatchObject({ kind: "failed" });
    });

    it("passes through abort errors and normalizes request failures", async () => {
        const abortError = new DOMException("Operation aborted", "AbortError");
        const controller = new AbortController();
        controller.abort(abortError);
        const abortRequest = vi.fn(async () => {
            throw abortError;
        });
        await expect(
            fetchTodoContext({ client: createMockClient(abortRequest), signal: controller.signal }),
        ).rejects.toBe(abortError);

        const serverError = new MatrixError({ errcode: "M_NOT_FOUND", error: "Todo 集成未启用" }, 404);
        const failedRequest = vi.fn(async () => {
            throw serverError;
        });
        await expect(fetchTodoContext({ client: createMockClient(failedRequest) })).rejects.toMatchObject({
            kind: "not_enabled",
            httpStatus: 404,
            detail: "Todo 集成未启用",
        });
    });

    it("throws invalid_response for malformed payloads", async () => {
        const authedRequest = vi.fn(async () => ({ linked: "yes" }));
        await expect(fetchTodoContext({ client: createMockClient(authedRequest) })).rejects.toMatchObject({
            kind: "invalid_response",
        });
    });
});

describe("assignTodo", () => {
    it("posts a trimmed snake_case payload and returns the response when ok is true", async () => {
        const signal = new AbortController().signal;
        const response = { ok: true, todo: { id: "t-1", title: "买牛奶" } };
        const authedRequest = vi.fn(async () => response);
        const client = createMockClient(authedRequest);

        const result = await assignTodo(
            {
                title: "  买牛奶  ",
                content: "第一行\n第二行  ",
                group_id: " default ",
                assigned_to: " bob ",
                due_at: "2026-12-28T12:00:00.000Z",
            },
            { client, signal },
        );

        expect(authedRequest).toHaveBeenCalledWith(
            Method.Post,
            TODO_ASSIGN_PATH,
            {},
            {
                title: "买牛奶",
                content: "第一行\n第二行  ",
                group_id: "default",
                assigned_to: "bob",
                due_at: "2026-12-28T12:00:00.000Z",
            },
            { prefix: ClientPrefix.Unstable, abortSignal: signal },
        );
        expect(result).toBe(response);
    });

    it("accepts ok === true or a todo object and omits absent optional fields", async () => {
        const authedRequest = vi.fn<AuthedRequest>(async () => ({ ok: true }));
        const client = createMockClient(authedRequest);

        const result = await assignTodo({ title: "任务", content: "内容", assigned_to: "bob" }, { client });

        expect(result).toEqual({ ok: true });
        const payload = authedRequest.mock.calls[0]?.[3] as Record<string, unknown>;
        expect(payload).toEqual({ title: "任务", content: "内容", assigned_to: "bob" });
        expect("group_id" in payload).toBe(false);
        expect("due_at" in payload).toBe(false);

        authedRequest.mockClear();
        await assignTodo({ title: "任务", content: "内容", group_id: "   ", assigned_to: "bob" }, { client });
        const blankGroupPayload = authedRequest.mock.calls[0]?.[3] as Record<string, unknown>;
        expect(blankGroupPayload).toEqual({ title: "任务", content: "内容", assigned_to: "bob" });
        expect("group_id" in blankGroupPayload).toBe(false);

        const todoOnlyClient = createMockClient(vi.fn<AuthedRequest>(async () => ({ todo: { id: "t-1" } })));
        await expect(
            assignTodo({ title: "任务", content: "内容", assigned_to: "bob" }, { client: todoOnlyClient }),
        ).resolves.toEqual({ todo: { id: "t-1" } });
    });

    it("throws invalid_response for malformed success payloads", async () => {
        for (const response of [{ ok: false }, { todo: null }, {}, null, "oops", []]) {
            const authedRequest = vi.fn(async () => response);
            await expect(
                assignTodo(
                    { title: "任务", content: "内容", assigned_to: "bob" },
                    { client: createMockClient(authedRequest) },
                ),
            ).rejects.toMatchObject({ kind: "invalid_response" });
        }
    });

    it("normalizes timezone-aware RFC3339 due_at to UTC ISO and omits empty values", async () => {
        const authedRequest = vi.fn<AuthedRequest>(async () => ({ ok: true }));
        const client = createMockClient(authedRequest);

        await assignTodo(
            { title: "任务", content: "内容", assigned_to: "bob", due_at: "2026-12-31T10:00:00+08:00" },
            { client },
        );
        expect((authedRequest.mock.calls[0]?.[3] as Record<string, unknown>).due_at).toBe("2026-12-31T02:00:00.000Z");

        authedRequest.mockClear();
        await assignTodo(
            { title: "任务", content: "内容", assigned_to: "bob", due_at: " 2026-12-31T10:00:00Z " },
            { client },
        );
        expect((authedRequest.mock.calls[0]?.[3] as Record<string, unknown>).due_at).toBe("2026-12-31T10:00:00.000Z");

        authedRequest.mockClear();
        await assignTodo(
            { title: "任务", content: "内容", assigned_to: "bob", due_at: "2026-12-31T10:00:00.123456Z" },
            { client },
        );
        expect((authedRequest.mock.calls[0]?.[3] as Record<string, unknown>).due_at).toBe("2026-12-31T10:00:00.123Z");

        authedRequest.mockClear();
        await assignTodo({ title: "任务", content: "内容", assigned_to: "bob", due_at: "   " }, { client });
        const payload = authedRequest.mock.calls[0]?.[3] as Record<string, unknown>;
        expect(payload).toEqual({ title: "任务", content: "内容", assigned_to: "bob" });
        expect("due_at" in payload).toBe(false);
    });

    it("rejects due_at values that are not timezone-aware RFC3339 timestamps", async () => {
        const authedRequest = vi.fn(async () => ({ ok: true }));
        const client = createMockClient(authedRequest);
        const invalidDueAts = [
            "2026-12-31",
            "2026/12/31T10:00:00Z",
            "Dec 31 2026",
            "2026-12-31T10:00:00",
            "2026-12-31T10:00Z",
            "2026-02-30T10:00:00Z",
            "2025-02-29T10:00:00Z",
            "2026-13-01T10:00:00Z",
            "2026-12-31T24:00:00Z",
            "2026-12-31T10:00:60Z",
            "2026-12-31T10:00:00+24:00",
            "2026-12-31T10:00:00+08:60",
        ];
        for (const due_at of invalidDueAts) {
            await expect(
                assignTodo({ title: "任务", content: "内容", assigned_to: "bob", due_at }, { client }),
            ).rejects.toMatchObject({ kind: "invalid_input", field: "due" });
        }
        expect(authedRequest).not.toHaveBeenCalled();
    });

    it("validates input before sending any request", async () => {
        const authedRequest = vi.fn(async () => ({ ok: true }));
        const client = createMockClient(authedRequest);

        await expect(
            assignTodo({ title: "   ", content: "内容", assigned_to: "bob" }, { client }),
        ).rejects.toMatchObject({ kind: "invalid_input", field: "title" });
        await expect(
            assignTodo({ title: "任务", content: "内容", assigned_to: "  " }, { client }),
        ).rejects.toMatchObject({ kind: "invalid_input", field: "assignee" });
        await expect(
            assignTodo({ title: "任务", content: 123 as unknown as string, assigned_to: "bob" }, { client }),
        ).rejects.toMatchObject({ kind: "invalid_input" });
        await expect(
            assignTodo({ title: "任务", content: "内容", assigned_to: "bob", due_at: "not-a-date" }, { client }),
        ).rejects.toMatchObject({ kind: "invalid_input", field: "due" });

        expect(authedRequest).not.toHaveBeenCalled();
    });

    it("passes through abort errors, normalizes failures and handles missing client", async () => {
        const abortError = new DOMException("Operation aborted", "AbortError");
        const controller = new AbortController();
        controller.abort(abortError);
        const abortRequest = vi.fn(async () => {
            throw abortError;
        });
        await expect(
            assignTodo(
                { title: "任务", content: "内容", assigned_to: "bob" },
                { client: createMockClient(abortRequest), signal: controller.signal },
            ),
        ).rejects.toBe(abortError);

        const forbidden = new MatrixError({ errcode: "M_FORBIDDEN", error: "not allowed" }, 403);
        const failedRequest = vi.fn(async () => {
            throw forbidden;
        });
        await expect(
            assignTodo(
                { title: "任务", content: "内容", assigned_to: "bob" },
                { client: createMockClient(failedRequest) },
            ),
        ).rejects.toMatchObject({ kind: "unauthorized", httpStatus: 403, detail: "not allowed" });

        vi.spyOn(MatrixClientPeg, "get").mockReturnValue(null);
        await expect(assignTodo({ title: "任务", content: "内容", assigned_to: "bob" })).rejects.toMatchObject({
            kind: "failed",
        });
    });
});
