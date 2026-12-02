"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  Clock3,
  LockKeyhole,
  Pencil,
  Plus,
  Trash2,
  Wallet,
} from "lucide-react";
import { formatInTimeZone } from "date-fns-tz";
import { formatMoney } from "@/i18n/format-money";
import { useErrorMessage } from "@/i18n/errors";
import { confirmAction } from "@/lib/client/alerts";
import { isAmbiguousWrite } from "@/lib/client/attendance-ceremony";
import {
  subCompanyMoneyInputSchema,
  subCompanyMoneyListSchema,
  subCompanyMoneyUpdateSchema,
  type SubCompanyMoneyApproveInput,
  type SubCompanyMoneyDeleteInput,
  type SubCompanyMoneyInput,
  type SubCompanyMoneyStatus,
  type SubCompanyMoneyTransactionRecord,
  type SubCompanyMoneyUpdateInput,
} from "@/modules/sub-company-money/contracts";
import { useFreshness } from "@/store/freshness";
import { useQueryView } from "@/store/use-query-view";
import {
  useAddSubCompanyMoneyMutation,
  useApproveSubCompanyMoneyMutation,
  useDeleteSubCompanyMoneyMutation,
  useEditSubCompanyMoneyMutation,
  useSubCompanyMoneyQuery,
} from "@/store/features/sub-company-money/api";
import { Modal } from "./modal";
import {
  Empty,
  ErrorNotice,
  Loading,
  Notice,
  PageHeader,
  Pagination,
  Refresh,
} from "./ui";
import styles from "./sub-company-money-workspace.module.css";

type Filters = {
  search: string;
  status: "" | SubCompanyMoneyStatus;
  from: string;
  to: string;
};
type Operation =
  | { kind: "create"; input: SubCompanyMoneyInput }
  | { kind: "edit"; id: string; input: SubCompanyMoneyUpdateInput }
  | {
      kind: "delete";
      id: string;
      input: SubCompanyMoneyDeleteInput;
      lastOnPage: boolean;
      page: number;
    }
  | { kind: "approve"; id: string; input: SubCompanyMoneyApproveInput };
type Success = "created" | "updated" | "deleted" | "transferred";
const emptyFilters: Filters = { search: "", status: "", from: "", to: "" };
const pageSize = 20;

export function SubCompanyMoneyWorkspace({
  canApprove,
}: {
  canApprove: boolean;
}) {
  const t = useTranslations("subCompanyMoney");
  const locale = useLocale();
  const formatter = useFormatter();
  const errorMessage = useErrorMessage();
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [filterDraft, setFilterDraft] = useState<Filters>(emptyFilters);
  const query = useSubCompanyMoneyQuery(
    {
      page,
      pageSize,
      ...(filters.search ? { search: filters.search } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.from ? { from: filters.from } : {}),
      ...(filters.to ? { to: filters.to } : {}),
    },
    useFreshness(true),
  );
  const { data, loading, error, refresh, isFetching } = useQueryView(query);
  const [add] = useAddSubCompanyMoneyMutation();
  const [edit] = useEditSubCompanyMoneyMutation();
  const [remove] = useDeleteSubCompanyMoneyMutation();
  const [approve] = useApproveSubCompanyMoneyMutation();
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] =
    useState<SubCompanyMoneyTransactionRecord | null>(null);
  const [draft, setDraft] = useState(() => ({
    amount: "",
    date: formatInTimeZone(new Date(), "Asia/Dhaka", "yyyy-MM-dd"),
    note: "",
  }));
  const [invalid, setInvalid] = useState<{
    amount?: boolean;
    date?: boolean;
    note?: boolean;
  }>({});
  const [filterInvalid, setFilterInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [uncertain, setUncertain] = useState<Operation | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [completed, setCompleted] = useState<Success | null>(null);
  const gate = useRef(false);
  const active = useRef(true);
  const generation = useRef(0);
  const pending = useRef<Operation | null>(null);
  const write = useRef<{ abort(): void } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const locked = busy || confirming || uncertain !== null;
  const money = (amount: string) =>
    formatMoney(amount, "৳", locale).replace("৳ ", "৳");
  const date = (value: string) =>
    formatter.dateTime(new Date(`${value}T00:00:00Z`), {
      dateStyle: "medium",
      timeZone: "UTC",
    });
  const timestamp = (value: string) =>
    formatter.dateTime(new Date(value), {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Asia/Dhaka",
    });

  useEffect(() => {
    active.current = true;
    const started = generation.current;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!pending.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      active.current = false;
      generation.current = started + 1;
      if (write.current && pending.current) setUncertain(pending.current);
      write.current?.abort();
      write.current = null;
      gate.current = false;
      setBusy(false);
      setConfirming(false);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, []);

  function openForm(record?: SubCompanyMoneyTransactionRecord) {
    if (locked || gate.current || (record && record.status !== "PENDING"))
      return;
    setEditing(record ?? null);
    setDraft(
      record
        ? { amount: record.amount, date: record.date, note: record.note ?? "" }
        : {
            amount: "",
            date: formatInTimeZone(new Date(), "Asia/Dhaka", "yyyy-MM-dd"),
            note: "",
          },
    );
    setActionError(null);
    setCompleted(null);
    setInvalid({});
    setFormOpen(true);
  }

  async function run(
    operation: Operation,
    confirmation?: Parameters<typeof confirmAction>[0],
  ) {
    if (gate.current || (operation.kind === "approve" && !canApprove)) return;
    gate.current = true;
    const started = generation.current;
    const current = () => active.current && generation.current === started;
    let submitted = false;
    setActionError(null);
    setCompleted(null);
    try {
      if (confirmation) {
        setConfirming(true);
        const accepted = await confirmAction(confirmation);
        if (!accepted || !current()) return;
        setConfirming(false);
      }
      if (!current()) return;
      setBusy(true);
      pending.current = operation;
      submitted = true;
      const request =
        operation.kind === "create"
          ? add(operation.input)
          : operation.kind === "edit"
            ? edit({ id: operation.id, input: operation.input })
            : operation.kind === "delete"
              ? remove({ id: operation.id, input: operation.input })
              : approve({ id: operation.id, input: operation.input });
      write.current = request;
      await request.unwrap();
      if (!current()) return;
      pending.current = null;
      setUncertain(null);
      setFormOpen(false);
      setEditing(null);
      setCompleted(
        operation.kind === "create"
          ? "created"
          : operation.kind === "edit"
            ? "updated"
            : operation.kind === "delete"
              ? "deleted"
              : "transferred",
      );
      if (operation.kind === "create") setPage(1);
      if (
        operation.kind === "delete" &&
        operation.lastOnPage &&
        operation.page > 1
      )
        setPage(operation.page - 1);
    } catch (failure) {
      if (!current()) return;
      setActionError(failure);
      if (submitted && isAmbiguousWrite(failure)) {
        setUncertain(operation);
      } else {
        pending.current = null;
        setUncertain(null);
        const code =
          failure && typeof failure === "object" && "code" in failure
            ? failure.code
            : "";
        if (
          [
            "TRANSACTION_CONFLICT",
            "TRANSACTION_DELETED",
            "SUB_COMPANY_TRANSACTION_LOCKED",
          ].includes(String(code))
        ) {
          setFormOpen(false);
          setEditing(null);
          refresh();
        }
      }
    } finally {
      if (generation.current === started) {
        write.current = null;
        gate.current = false;
        if (active.current) {
          setBusy(false);
          setConfirming(false);
        }
      }
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || gate.current) return;
    const input = { ...draft, requestId: crypto.randomUUID() };
    const parsed = editing
      ? subCompanyMoneyUpdateSchema.safeParse({
          ...input,
          expectedVersion: editing.version,
        })
      : subCompanyMoneyInputSchema.safeParse(input);
    if (!parsed.success) {
      const fields = Object.fromEntries(
        parsed.error.issues.map((issue) => [String(issue.path[0]), true]),
      );
      setInvalid(fields);
      formRef.current
        ?.querySelector<HTMLElement>(`[name="${Object.keys(fields)[0]}"]`)
        ?.focus();
      return;
    }
    setInvalid({});
    void run(
      editing
        ? {
            kind: "edit",
            id: editing.id,
            input: { ...parsed.data, expectedVersion: editing.version },
          }
        : { kind: "create", input: parsed.data },
    );
  }

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked) return;
    const next = { ...filterDraft, search: filterDraft.search.trim() };
    const valid = subCompanyMoneyListSchema.safeParse({
      page: 1,
      pageSize,
      ...(next.search ? { search: next.search } : {}),
      ...(next.status ? { status: next.status } : {}),
      ...(next.from ? { from: next.from } : {}),
      ...(next.to ? { to: next.to } : {}),
    }).success;
    setFilterInvalid(!valid);
    if (valid) {
      setFilters(next);
      setFilterDraft(next);
      setPage(1);
    }
  }

  const retryPanel = uncertain && (
    <div className={styles.retry} role="status">
      <p>{t("uncertain")}</p>
      <div className="buttons">
        <button
          type="button"
          className="button secondary"
          disabled={busy || confirming}
          onClick={() => void run(uncertain)}
        >
          {busy ? t("saving") : t("retrySame")}
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={busy || confirming}
          onClick={() => refresh()}
        >
          {t("refresh")}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <PageHeader
        eyebrow={t("eyebrow")}
        title={t("title")}
        description={t("description")}
        action={
          <div className="buttons">
            <Refresh onClick={() => !busy && !confirming && refresh()} />
            <button
              className="button"
              type="button"
              disabled={locked || !!error}
              onClick={() => openForm()}
            >
              <Plus size={16} />
              {t("addMoney")}
            </button>
          </div>
        }
      />
      <ErrorNotice
        message={
          error || (!formOpen && actionError ? errorMessage(actionError) : "")
        }
      />
      {completed && (
        <Notice notify>
          <Check size={16} />
          {t(completed)}
        </Notice>
      )}
      {!formOpen && retryPanel}
      {data && (
        <div className={styles.summary}>
          <section
            className={`${styles.summaryCard} ${styles.pendingCard}`}
            aria-label={t("pendingBalance")}
          >
            <div className={styles.summaryLabel}>
              <span>{t("pendingBalance")}</span>
              <Wallet size={19} />
            </div>
            <strong>{money(data.summary.balance)}</strong>
            <p>{t("pendingCount", { count: data.summary.pendingCount })}</p>
          </section>
          <section
            className={styles.summaryCard}
            aria-label={t("totalTransferred")}
          >
            <div className={styles.summaryLabel}>
              <span>{t("totalTransferred")}</span>
              <ArrowUpRight size={18} />
            </div>
            <strong>{money(data.summary.totalTransferred)}</strong>
            <p>{t("transferredHelp")}</p>
          </section>
          <section
            className={styles.summaryCard}
            aria-label={t("totalReceived")}
          >
            <div className={styles.summaryLabel}>
              <span>{t("totalReceived")}</span>
              <Plus size={18} />
            </div>
            <strong>{money(data.summary.totalReceived)}</strong>
            <p>{t("receivedHelp")}</p>
          </section>
        </div>
      )}
      <div className={styles.flow}>
        <span>{t("flowAdded")}</span>
        <ArrowRight size={15} aria-hidden="true" />
        <span>{t("flowApproval")}</span>
        <ArrowRight size={15} aria-hidden="true" />
        <span>{t("flowCompany")}</span>
        <p>{canApprove ? t("adminHint") : t("approvalHint")}</p>
      </div>
      <section className={`card ${styles.history}`}>
        <div className="card-header">
          <div>
            <h2>{t("history")}</h2>
            <p>{t("historyHelp")}</p>
          </div>
          <span className="muted" role="status">
            {isFetching
              ? t("refreshing")
              : t("records", { count: data?.total ?? 0 })}
          </span>
        </div>
        <form className={styles.filters} onSubmit={applyFilters}>
          <div className="field">
            <label htmlFor="sub-money-search">{t("search")}</label>
            <input
              id="sub-money-search"
              type="search"
              maxLength={200}
              value={filterDraft.search}
              disabled={locked}
              onChange={(e) =>
                setFilterDraft({ ...filterDraft, search: e.target.value })
              }
            />
          </div>
          <div className="field">
            <label htmlFor="sub-money-status">{t("status")}</label>
            <select
              id="sub-money-status"
              value={filterDraft.status}
              disabled={locked}
              onChange={(e) =>
                setFilterDraft({
                  ...filterDraft,
                  status: e.target.value as Filters["status"],
                })
              }
            >
              <option value="">{t("allStatuses")}</option>
              <option value="PENDING">{t("pending")}</option>
              <option value="APPROVED">{t("approved")}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="sub-money-from">{t("from")}</label>
            <input
              id="sub-money-from"
              type="date"
              value={filterDraft.from}
              max={filterDraft.to || undefined}
              disabled={locked}
              onChange={(e) =>
                setFilterDraft({ ...filterDraft, from: e.target.value })
              }
            />
          </div>
          <div className="field">
            <label htmlFor="sub-money-to">{t("to")}</label>
            <input
              id="sub-money-to"
              type="date"
              value={filterDraft.to}
              min={filterDraft.from || undefined}
              disabled={locked}
              onChange={(e) =>
                setFilterDraft({ ...filterDraft, to: e.target.value })
              }
            />
          </div>
          <div className={styles.filterActions}>
            <button
              className="button secondary"
              type="submit"
              disabled={locked}
            >
              {t("apply")}
            </button>
            <button
              className="button secondary"
              type="button"
              disabled={locked}
              onClick={() => {
                setFilters(emptyFilters);
                setFilterDraft(emptyFilters);
                setPage(1);
                setFilterInvalid(false);
              }}
            >
              {t("clear")}
            </button>
            <span className="muted">{t("summaryGlobal")}</span>
          </div>
          {filterInvalid && (
            <ErrorNotice message={t("invalidRange")} notify={false} />
          )}
        </form>
        {loading ? (
          <Loading />
        ) : !data?.items.length ? (
          <Empty title={t("emptyTitle")} description={t("emptyDescription")} />
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t("date")}</th>
                <th>{t("amount")}</th>
                <th>{t("details")}</th>
                <th>{t("status")}</th>
                <th>{t("actions")}</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((record) => (
                <tr key={record.id}>
                  <td data-label={t("date")}>
                    <div className={styles.cell}>
                      <strong>{date(record.date)}</strong>
                      <small>
                        {t("recordedAt", { time: timestamp(record.createdAt) })}
                      </small>
                    </div>
                  </td>
                  <td data-label={t("amount")}>
                    <span className={styles.amount}>
                      {money(record.amount)}
                    </span>
                  </td>
                  <td data-label={t("details")}>
                    <div className={styles.cell}>
                      {record.note ? (
                        <>
                          <p
                            className={`${styles.note} ${styles.notePreview}`}
                            title={record.note}
                          >
                            {record.note}
                          </p>
                          {record.note.length > 150 && (
                            <details className={styles.noteFull}>
                              <summary>{t("viewNote")}</summary>
                              <p className={styles.note}>{record.note}</p>
                            </details>
                          )}
                        </>
                      ) : (
                        <span className="muted">{t("noNote")}</span>
                      )}
                      <small>
                        {t("addedBy", {
                          name:
                            record.createdBy?.name ||
                            record.createdBy?.email ||
                            t("deletedPerson"),
                        })}
                      </small>
                    </div>
                  </td>
                  <td data-label={t("status")}>
                    <div className={styles.cell}>
                      <span
                        className={`${styles.status} ${record.status === "PENDING" ? styles.pending : styles.approved}`}
                      >
                        {record.status === "PENDING" ? (
                          <Clock3 size={14} />
                        ) : (
                          <LockKeyhole size={14} />
                        )}{" "}
                        {t(
                          record.status === "PENDING" ? "pending" : "approved",
                        )}
                      </span>
                      {record.status === "APPROVED" ? (
                        <small>
                          {t("approvedBy", {
                            name:
                              record.approvedBy?.name ||
                              record.approvedBy?.email ||
                              t("deletedPerson"),
                          })}
                          {record.approvedAt && (
                            <>
                              <br />
                              {timestamp(record.approvedAt)}
                            </>
                          )}
                        </small>
                      ) : (
                        <small>{t("awaitingApproval")}</small>
                      )}
                    </div>
                  </td>
                  <td data-label={t("actions")}>
                    {record.status === "PENDING" ? (
                      <div className={styles.rowActions}>
                        <button
                          type="button"
                          className="button small secondary"
                          disabled={locked || isFetching}
                          onClick={() => openForm(record)}
                        >
                          <Pencil size={13} />
                          {t("edit")}
                        </button>
                        <button
                          type="button"
                          className="button small secondary"
                          disabled={locked || isFetching}
                          onClick={() =>
                            void run(
                              {
                                kind: "delete",
                                id: record.id,
                                input: {
                                  requestId: crypto.randomUUID(),
                                  expectedVersion: record.version,
                                },
                                lastOnPage: data.items.length === 1,
                                page,
                              },
                              {
                                title: t("deleteTitle"),
                                text: t("deleteDescription", {
                                  amount: money(record.amount),
                                  date: date(record.date),
                                }),
                                confirmText: t("delete"),
                                danger: true,
                              },
                            )
                          }
                        >
                          <Trash2 size={13} />
                          {t("delete")}
                        </button>
                        {canApprove && (
                          <button
                            type="button"
                            className="button small"
                            disabled={locked || isFetching}
                            onClick={() =>
                              void run(
                                {
                                  kind: "approve",
                                  id: record.id,
                                  input: {
                                    requestId: crypto.randomUUID(),
                                    expectedVersion: record.version,
                                  },
                                },
                                {
                                  title: t("approveTitle"),
                                  text: t("approveDescription", {
                                    amount: money(record.amount),
                                    date: date(record.date),
                                  }),
                                  confirmText: t("approve"),
                                },
                              )
                            }
                          >
                            <Check size={13} />
                            {t("approve")}
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="muted">{t("locked")}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {data && (
          <Pagination
            page={page}
            pageSize={data.pageSize}
            total={data.total}
            loading={locked || isFetching}
            onPage={setPage}
          />
        )}
      </section>
      {formOpen && (
        <Modal
          title={t(editing ? "editTitle" : "addTitle")}
          close={() => {
            if (!locked && !gate.current) setFormOpen(false);
          }}
        >
          <form
            ref={formRef}
            className={styles.form}
            onSubmit={save}
            aria-busy={busy}
          >
            <p>{t(editing ? "editHelp" : "addHelp")}</p>
            <ErrorNotice
              message={actionError ? errorMessage(actionError) : ""}
            />
            {retryPanel}
            <div className="field">
              <label htmlFor="sub-money-amount">{t("amountCurrency")}</label>
              <input
                id="sub-money-amount"
                name="amount"
                type="text"
                inputMode="decimal"
                required
                autoComplete="off"
                value={draft.amount}
                disabled={locked}
                aria-invalid={invalid.amount || undefined}
                aria-describedby="sub-money-amount-help"
                onChange={(e) => {
                  setDraft({ ...draft, amount: e.target.value });
                  setInvalid({ ...invalid, amount: false });
                }}
              />
              <small id="sub-money-amount-help">
                {invalid.amount ? t("amountInvalid") : t("amountHelp")}
              </small>
            </div>
            <div className="field">
              <label htmlFor="sub-money-date">{t("date")}</label>
              <input
                id="sub-money-date"
                name="date"
                type="date"
                required
                value={draft.date}
                disabled={locked}
                aria-invalid={invalid.date || undefined}
                onChange={(e) => {
                  setDraft({ ...draft, date: e.target.value });
                  setInvalid({ ...invalid, date: false });
                }}
              />
              {invalid.date && <small>{t("dateInvalid")}</small>}
            </div>
            <div className="field">
              <label htmlFor="sub-money-note">{t("note")}</label>
              <textarea
                id="sub-money-note"
                name="note"
                rows={3}
                maxLength={500}
                value={draft.note}
                disabled={locked}
                aria-invalid={invalid.note || undefined}
                onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              />
              <small>{t("noteLimit", { count: draft.note.length })}</small>
            </div>
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                disabled={locked}
                onClick={() => setFormOpen(false)}
              >
                {t("cancel")}
              </button>
              <button type="submit" className="button" disabled={locked}>
                {busy ? t("saving") : t(editing ? "save" : "addMoney")}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
