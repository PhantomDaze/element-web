/*
Copyright 2026 Element Creations Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { render, screen, waitFor, within, fireEvent } from "test-utils-rtl";
import userEvent from "@testing-library/user-event";
import { GenericToast } from "@element-hq/web-shared-components";
import { type MatrixEvent } from "matrix-js-sdk/src/matrix";
import { vi, describe, it, expect, beforeEach, afterEach, type MockInstance } from "vitest";
import { mkMessage, stubClient } from "test-utils";

import { _t } from "../../../languageHandler";
import ToastStore from "../../../stores/ToastStore";
import { type TodoContext, TodoError, assignTodo, fetchTodoContext, parseLocalDueAt } from "../../../todo/todo";
import { TodoAssignDialog } from "./TodoAssignDialog";

vi.mock("../../../todo/todo", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../todo/todo")>();
    return {
        ...actual,
        fetchTodoContext: vi.fn(),
        assignTodo: vi.fn(),
    };
});

const UNLINKED_CONTEXT: TodoContext = {
    linked: false,
    username: null,
    groups: [],
    targets: [],
};

const LINKED_CONTEXT: TodoContext = {
    linked: true,
    username: "me",
    groups: [
        { id: "group-a", name: "Group A" },
        { id: "group-b", name: "Group B" },
    ],
    targets: [
        { group_id: "group-a", user_id: "user-me", username: "me", matrix_user_id: "@me:example.com" },
        { group_id: "group-a", user_id: "2", username: "bob", matrix_user_id: "@bob:example.com" },
        { group_id: "group-b", user_id: "user-carol", username: "carol" },
    ],
};

function makeMessageEvent(body: string): MatrixEvent {
    return mkMessage({ event: true, user: "@alice:example.com", room: "!room:example.com", msg: body });
}

function renderDialog(mxEvent: MatrixEvent = makeMessageEvent("Hello world")): {
    onFinished: ReturnType<typeof vi.fn>;
    unmount: () => void;
} {
    const onFinished = vi.fn();
    const { unmount } = render(<TodoAssignDialog mxEvent={mxEvent} onFinished={onFinished} />);
    return { onFinished, unmount };
}

async function renderLinked(context: TodoContext = LINKED_CONTEXT): Promise<ReturnType<typeof vi.fn>> {
    vi.mocked(fetchTodoContext).mockResolvedValue(context);
    const { onFinished } = renderDialog();
    await screen.findByTestId("todo-assign-form");
    return onFinished;
}

describe("TodoAssignDialog", () => {
    let toastSpy: MockInstance;
    let dismissSpy: MockInstance;

    beforeEach(() => {
        stubClient();
        vi.mocked(fetchTodoContext).mockReset();
        vi.mocked(assignTodo).mockReset();
        toastSpy = vi.spyOn(ToastStore.sharedInstance(), "addOrReplaceToast");
        dismissSpy = vi.spyOn(ToastStore.sharedInstance(), "dismissToast");
    });

    afterEach(() => {
        toastSpy.mockRestore();
        dismissSpy.mockRestore();
        ToastStore.sharedInstance().reset();
        vi.mocked(fetchTodoContext).mockReset();
        vi.mocked(assignTodo).mockReset();
    });

    it("shows a loading state immediately and aborts the request on unmount", () => {
        let capturedSignal: AbortSignal | undefined;
        vi.mocked(fetchTodoContext).mockImplementation((options) => {
            capturedSignal = options?.signal;
            return new Promise(() => {});
        });

        const { unmount } = renderDialog();

        expect(fetchTodoContext).toHaveBeenCalledTimes(1);
        const status = screen.getByTestId("todo-assign-loading");
        expect(status).toHaveAttribute("role", "status");
        expect(status).toHaveTextContent(_t("neboer|todo|loading"));
        expect(screen.getByTestId("todo-assign-spinner")).toHaveAttribute("role", "progressbar");
        expect(screen.queryByTestId("todo-assign-form")).toBeNull();

        unmount();
        expect(capturedSignal?.aborted).toBe(true);
    });

    it("shows a not-assignable error without loading context when the event cannot be assigned", async () => {
        const { onFinished } = renderDialog(makeMessageEvent("   "));

        expect(screen.getByTestId("todo-assign-not-assignable")).toHaveTextContent(
            _t("neboer|todo|error_not_assignable"),
        );
        expect(screen.getByRole("alert")).toBeInTheDocument();
        expect(fetchTodoContext).not.toHaveBeenCalled();
        expect(screen.queryByTestId("dialog-cancel-button")).toBeNull();

        const closeButton = screen.getByTestId("dialog-primary-button");
        expect(closeButton).toHaveTextContent(_t("neboer|todo|close"));
        await userEvent.click(closeButton);
        expect(onFinished).toHaveBeenCalledTimes(1);
    });

    it("shows the unlinked hint with only a close button", async () => {
        vi.mocked(fetchTodoContext).mockResolvedValue(UNLINKED_CONTEXT);
        const { onFinished } = renderDialog();

        const unlinked = await screen.findByTestId("todo-assign-unlinked");
        expect(unlinked).toHaveTextContent(_t("neboer|todo|unlinked_hint"));
        // 锁住绑定指引中的命令与占位参数
        expect(unlinked).toHaveTextContent("link-todo");
        expect(unlinked).toHaveTextContent("<your Matrix ID>");
        expect(unlinked).toHaveTextContent("<todo username>");
        expect(screen.queryByTestId("todo-assign-form")).toBeNull();
        expect(screen.queryByTestId("dialog-cancel-button")).toBeNull();
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("neboer|todo|close"));

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(onFinished).toHaveBeenCalledTimes(1);
        expect(assignTodo).not.toHaveBeenCalled();
    });

    it("shows load error detail and lets the user close the dialog", async () => {
        vi.mocked(fetchTodoContext).mockRejectedValue(
            new TodoError("failed", "context failed", "server unavailable", 500),
        );
        const { onFinished } = renderDialog();

        const error = await screen.findByTestId("todo-assign-load-error");
        expect(error).toHaveAttribute("role", "alert");
        expect(error).toHaveTextContent(_t("neboer|todo|error_load_failed", { error: "server unavailable" }));

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        expect(onFinished).toHaveBeenCalledTimes(1);
    });

    it("shows a generic load error when the context error has no detail", async () => {
        vi.mocked(fetchTodoContext).mockRejectedValue(new TodoError("failed"));
        renderDialog();

        const error = await screen.findByTestId("todo-assign-load-error");
        expect(error).toHaveTextContent(_t("neboer|todo|error_load_unknown"));
    });

    it.each(["not_enabled", "unauthorized"] as const)(
        "maps load TodoError kind %s to a dedicated error",
        async (kind) => {
            vi.mocked(fetchTodoContext).mockRejectedValue(new TodoError(kind));
            renderDialog();

            const error = await screen.findByTestId("todo-assign-load-error");
            const expected =
                kind === "not_enabled" ? _t("neboer|todo|error_not_enabled") : _t("neboer|todo|error_unauthorized");
            expect(error).toHaveTextContent(expected);
        },
    );

    it("shows server detail for 403 load errors and falls back to generic text without detail", async () => {
        vi.mocked(fetchTodoContext).mockRejectedValue(
            new TodoError(
                "unauthorized",
                "Todo service request is not authorized",
                "Matrix 用户尚未绑定 todo 账号",
                403,
            ),
        );
        const first = renderDialog();

        const error = await screen.findByTestId("todo-assign-load-error");
        expect(error).toHaveTextContent(
            _t("neboer|todo|error_load_failed", { error: "Matrix 用户尚未绑定 todo 账号" }),
        );
        expect(error).not.toHaveTextContent(_t("neboer|todo|error_unauthorized"));
        first.unmount();

        vi.mocked(fetchTodoContext).mockReset();
        vi.mocked(fetchTodoContext).mockRejectedValue(new TodoError("unauthorized", "forbidden", undefined, 403));
        renderDialog();

        const generic = await screen.findByTestId("todo-assign-load-error");
        expect(generic).toHaveTextContent(_t("neboer|todo|error_unauthorized"));
    });

    it("selects the default group and target, marks self, and filters targets when switching groups", async () => {
        await renderLinked();

        const groupSelect = screen.getByLabelText(_t("neboer|todo|group_label")) as HTMLSelectElement;
        const targetSelect = screen.getByLabelText(_t("neboer|todo|target_label")) as HTMLSelectElement;

        expect(groupSelect).toHaveValue("group-a");
        expect(targetSelect).toHaveValue("me");
        expect(
            within(targetSelect)
                .getAllByRole("option")
                .map((option) => option.textContent),
        ).toEqual([
            _t("neboer|todo|target_self", {
                target: _t("neboer|todo|target_option_with_matrix_id", {
                    username: "me",
                    matrixUserId: "@me:example.com",
                }),
            }),
            _t("neboer|todo|target_option_with_matrix_id", {
                username: "bob",
                matrixUserId: "@bob:example.com",
            }),
        ]);

        await userEvent.selectOptions(groupSelect, "group-b");

        expect(groupSelect).toHaveValue("group-b");
        expect(targetSelect).toHaveValue("carol");
        expect(
            within(targetSelect)
                .getAllByRole("option")
                .map((option) => option.textContent),
        ).toEqual(["carol"]);
    });

    it("prefills the title from the first line, truncates it, and shows the full message content", async () => {
        const longFirstLine = "T".repeat(130);
        const body = `${longFirstLine}\nsecond line\nthird line`;
        vi.mocked(fetchTodoContext).mockResolvedValue(LINKED_CONTEXT);
        renderDialog(makeMessageEvent(body));

        await screen.findByTestId("todo-assign-form");

        expect(screen.getByLabelText(_t("neboer|todo|title_label"))).toHaveValue("T".repeat(120));
        const content = screen.getByTestId("todo-assign-content");
        expect(screen.getByLabelText(_t("neboer|todo|content_label"))).toBe(content);
        expect(content.textContent).toBe(body);
    });

    it("renders no targets and disables submit when linked but groups and targets are empty", async () => {
        const context: TodoContext = {
            linked: true,
            username: "me",
            groups: [],
            targets: [],
        };
        const onFinished = await renderLinked(context);

        expect(screen.queryByLabelText(_t("neboer|todo|group_label"))).toBeNull();
        expect(screen.getByTestId("todo-assign-no-targets")).toHaveTextContent(_t("neboer|todo|no_targets"));
        expect(screen.getByLabelText(_t("neboer|todo|title_label"))).toHaveValue("Hello world");
        expect(screen.getByTestId("dialog-primary-button")).toBeDisabled();
        expect(screen.getByTestId("dialog-cancel-button")).not.toBeDisabled();
        expect(assignTodo).not.toHaveBeenCalled();
        expect(onFinished).not.toHaveBeenCalled();
    });

    it("shows no_targets and disables submit when the selected group has no targets", async () => {
        const context: TodoContext = {
            linked: true,
            username: "me",
            groups: [
                { id: "group-a", name: "Group A" },
                { id: "group-empty", name: "Empty Group" },
            ],
            targets: [{ group_id: "group-a", username: "bob", matrix_user_id: "@bob:example.com" }],
        };
        const onFinished = await renderLinked(context);

        const groupSelect = screen.getByLabelText(_t("neboer|todo|group_label"));
        await userEvent.selectOptions(groupSelect, "group-empty");

        expect(screen.getByTestId("todo-assign-no-targets")).toHaveTextContent(_t("neboer|todo|no_targets"));
        expect(screen.queryByLabelText(_t("neboer|todo|target_label"))).toBeNull();
        const submit = screen.getByTestId("dialog-primary-button");
        expect(submit).toBeDisabled();
        expect(screen.getByTestId("dialog-cancel-button")).not.toBeDisabled();

        await userEvent.click(submit);
        expect(assignTodo).not.toHaveBeenCalled();
        expect(onFinished).not.toHaveBeenCalled();
    });

    it("submits without due_at, shows the success toast, and calls onFinished", async () => {
        const context: TodoContext = {
            linked: true,
            username: "me",
            groups: [{ id: "group-a", name: "Group A" }],
            targets: [{ group_id: "group-a", username: "alice", matrix_user_id: "@alice:example.com" }],
        };
        vi.mocked(assignTodo).mockResolvedValue({ ok: true });
        const body = "Hello world\nsecond line";
        vi.mocked(fetchTodoContext).mockResolvedValue(context);
        const { onFinished } = renderDialog(makeMessageEvent(body));

        await screen.findByTestId("todo-assign-form");
        // 仅有一个分组时也展示分组选择
        expect(screen.getByLabelText(_t("neboer|todo|group_label"))).toHaveValue("group-a");

        const titleInput = screen.getByLabelText(_t("neboer|todo|title_label"));
        await userEvent.clear(titleInput);
        await userEvent.type(titleInput, "Custom title");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        await waitFor(() => expect(assignTodo).toHaveBeenCalledTimes(1));
        expect(vi.mocked(assignTodo).mock.calls[0][0]).toEqual({
            title: "Custom title",
            content: body,
            group_id: "group-a",
            assigned_to: "alice",
        });
        expect(vi.mocked(assignTodo).mock.calls[0][0]).not.toHaveProperty("due_at");
        expect(vi.mocked(assignTodo).mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);

        await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));

        expect(toastSpy).toHaveBeenCalledTimes(1);
        const addToast = toastSpy.mock.calls[0][0] as {
            key: string;
            title?: string;
            priority: number;
            component: unknown;
            props?: { description?: string; primaryLabel?: string; onPrimaryClick?: () => void };
        };
        expect(addToast.key).toMatch(/^todo-assign-success-\d+$/);
        expect(addToast.title).toBe(_t("neboer|todo|toast_title"));
        expect(addToast.priority).toBe(100);
        expect(addToast.component).toBe(GenericToast);
        expect(addToast.props?.description).toBe(_t("neboer|todo|toast_success", { username: "alice" }));
        expect(addToast.props?.primaryLabel).toBe(_t("action|ok"));

        addToast.props?.onPrimaryClick?.();
        expect(dismissSpy).toHaveBeenCalledWith(addToast.key);
    });

    it("sends due_at as a UTC ISO string when a due date is set", async () => {
        const context: TodoContext = {
            linked: true,
            username: "me",
            groups: [{ id: "group-a", name: "Group A" }],
            targets: [{ group_id: "group-a", username: "alice" }],
        };
        vi.mocked(assignTodo).mockResolvedValue({ ok: true });
        const onFinished = await renderLinked(context);

        const dueValue = "2026-12-31T15:30";
        fireEvent.change(screen.getByLabelText(_t("neboer|todo|due_label")), { target: { value: dueValue } });
        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        await waitFor(() => expect(assignTodo).toHaveBeenCalledTimes(1));
        const due = parseLocalDueAt(dueValue);
        expect(due.valid).toBe(true);
        if (!due.valid) throw new Error("unreachable");
        expect(vi.mocked(assignTodo).mock.calls[0][0]).toEqual({
            title: "Hello world",
            content: "Hello world",
            group_id: "group-a",
            assigned_to: "alice",
            due_at: due.iso,
        });
        expect(vi.mocked(assignTodo).mock.calls[0][0].due_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    });

    it("does not submit and shows an error when the title is empty", async () => {
        const onFinished = await renderLinked();

        await userEvent.clear(screen.getByLabelText(_t("neboer|todo|title_label")));
        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = screen.getByTestId("todo-assign-form-error");
        expect(error).toHaveTextContent(_t("neboer|todo|error_title_required"));
        await waitFor(() => expect(error).toHaveFocus());
        const titleInput = screen.getByLabelText(_t("neboer|todo|title_label"));
        expect(titleInput).toHaveAttribute("aria-invalid", "true");
        expect(titleInput).toHaveAttribute("aria-describedby", "mx_TodoAssignDialog_formError");
        expect(assignTodo).not.toHaveBeenCalled();
        expect(onFinished).not.toHaveBeenCalled();
    });

    it("does not submit and shows an error when the due date is invalid", async () => {
        const onFinished = await renderLinked();

        const dueInput = screen.getByLabelText(_t("neboer|todo|due_label")) as HTMLInputElement;
        // happy-dom 会把非法 datetime-local 值净化成空串，这里通过覆盖 value 模拟异常输入
        Object.defineProperty(dueInput, "value", {
            configurable: true,
            get: () => "2026-13-40T25:61",
            set: () => {},
        });
        fireEvent.change(dueInput);

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(screen.getByTestId("todo-assign-form-error")).toHaveTextContent(_t("neboer|todo|due_invalid"));
        const dueLabel = screen.getByLabelText(_t("neboer|todo|due_label"));
        expect(dueLabel).toHaveAttribute("aria-invalid", "true");
        expect(dueLabel).toHaveAttribute(
            "aria-describedby",
            "mx_TodoAssignDialog_dueHint mx_TodoAssignDialog_formError",
        );
        expect(assignTodo).not.toHaveBeenCalled();
        expect(onFinished).not.toHaveBeenCalled();
    });

    it("disables the form controls and buttons while the request is in flight", async () => {
        let resolveAssign: ((response: { ok: boolean }) => void) | undefined;
        vi.mocked(assignTodo).mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveAssign = resolve;
                }),
        );
        const onFinished = await renderLinked();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        expect(screen.getByTestId("dialog-primary-button")).toBeDisabled();
        expect(screen.getByTestId("dialog-primary-button")).toHaveTextContent(_t("neboer|todo|submitting"));
        expect(screen.getByTestId("dialog-cancel-button")).toBeDisabled();
        expect(screen.getByLabelText(_t("neboer|todo|title_label"))).toBeDisabled();
        expect(screen.getByLabelText(_t("neboer|todo|group_label"))).toBeDisabled();
        expect(screen.getByLabelText(_t("neboer|todo|target_label"))).toBeDisabled();
        expect(screen.getByLabelText(_t("neboer|todo|due_label"))).toBeDisabled();

        resolveAssign?.({ ok: true });
        await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    });

    it("aborts an in-flight assign request on unmount without toast or closing", async () => {
        let capturedSignal: AbortSignal | undefined;
        vi.mocked(assignTodo).mockImplementation((_request, options) => {
            capturedSignal = options?.signal;
            return new Promise(() => {});
        });
        vi.mocked(fetchTodoContext).mockResolvedValue(LINKED_CONTEXT);
        const { onFinished, unmount } = renderDialog();
        await screen.findByTestId("todo-assign-form");

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await waitFor(() => expect(assignTodo).toHaveBeenCalledTimes(1));
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        expect(capturedSignal?.aborted).toBe(false);

        unmount();
        expect(capturedSignal?.aborted).toBe(true);
        expect(toastSpy).not.toHaveBeenCalled();
        expect(onFinished).not.toHaveBeenCalled();
    });

    it("clears the previous error when retrying after a failed submit", async () => {
        let resolveSecond: ((response: { ok: boolean }) => void) | undefined;
        vi.mocked(assignTodo)
            .mockRejectedValueOnce(new TodoError("failed", "assign failed", "first failure", 500))
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveSecond = resolve;
                    }),
            );
        const onFinished = await renderLinked();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        const error = await screen.findByTestId("todo-assign-form-error");
        expect(error).toHaveTextContent(_t("neboer|todo|error_assign_failed", { error: "first failure" }));

        await userEvent.click(screen.getByTestId("dialog-primary-button"));
        await waitFor(() => expect(assignTodo).toHaveBeenCalledTimes(2));
        expect(screen.queryByTestId("todo-assign-form-error")).toBeNull();
        expect(screen.getByTestId("dialog-primary-button")).toBeDisabled();

        resolveSecond?.({ ok: true });
        await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
        expect(toastSpy).toHaveBeenCalledTimes(1);
    });

    it("shows the server detail when assignTodo rejects with a TodoError and keeps the dialog open", async () => {
        vi.mocked(assignTodo).mockRejectedValue(new TodoError("failed", "assign failed", "todo server exploded", 500));
        const onFinished = await renderLinked();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = await screen.findByTestId("todo-assign-form-error");
        expect(error).toHaveAttribute("role", "alert");
        expect(error).toHaveTextContent(_t("neboer|todo|error_assign_failed", { error: "todo server exploded" }));
        expect(onFinished).not.toHaveBeenCalled();
        expect(screen.getByTestId("todo-assign-form")).toBeInTheDocument();
        expect(screen.getByTestId("dialog-primary-button")).not.toBeDisabled();
    });

    it("shows a generic assign error when TodoError has no detail", async () => {
        vi.mocked(assignTodo).mockRejectedValue(new TodoError("failed"));
        const onFinished = await renderLinked();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = await screen.findByTestId("todo-assign-form-error");
        expect(error).toHaveTextContent(_t("neboer|todo|error_assign_unknown"));
        expect(onFinished).not.toHaveBeenCalled();
    });

    it.each(["Matrix 用户尚未绑定 todo 账号", "Only group admins can assign todos"])(
        "shows the server detail for 403 assign errors: %s",
        async (detail) => {
            vi.mocked(assignTodo).mockRejectedValue(
                new TodoError("unauthorized", "Todo service request is not authorized", detail, 403),
            );
            const onFinished = await renderLinked();

            await userEvent.click(screen.getByTestId("dialog-primary-button"));

            const error = await screen.findByTestId("todo-assign-form-error");
            expect(error).toHaveTextContent(_t("neboer|todo|error_assign_failed", { error: detail }));
            expect(error).not.toHaveTextContent(_t("neboer|todo|error_unauthorized"));
            expect(onFinished).not.toHaveBeenCalled();
        },
    );

    it.each(["not_enabled", "unauthorized"] as const)("maps TodoError kind %s to a dedicated error", async (kind) => {
        vi.mocked(assignTodo).mockRejectedValue(new TodoError(kind));
        const onFinished = await renderLinked();

        await userEvent.click(screen.getByTestId("dialog-primary-button"));

        const error = await screen.findByTestId("todo-assign-form-error");
        const expected =
            kind === "not_enabled" ? _t("neboer|todo|error_not_enabled") : _t("neboer|todo|error_unauthorized");
        expect(error).toHaveTextContent(expected);
        expect(onFinished).not.toHaveBeenCalled();
    });
});
