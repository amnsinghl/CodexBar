function _nullishCoalesce(lhs, rhsFn) {
  if (lhs != null) {
    return lhs;
  } else {
    return rhsFn();
  }
}
function _optionalChain(ops) {
  let lastAccessLHS = undefined;
  let value = ops[0];
  let i = 1;
  while (i < ops.length) {
    const op = ops[i];
    const fn = ops[i + 1];
    i += 2;
    if ((op === "optionalAccess" || op === "optionalCall") && value == null) {
      return undefined;
    }
    if (op === "access" || op === "optionalAccess") {
      lastAccessLHS = value;
      value = fn(value);
    } else if (op === "call" || op === "optionalCall") {
      value = fn((...args) => value.call(lastAccessLHS, ...args));
      lastAccessLHS = undefined;
    }
  }
  return value;
}
defineProvider({
  id: "opengateway",
  name: "OpenGateway",
  endpoints: ["https://apis.opengateway.ai"],
  auth: { type: "bearer", secret: "OPENGATEWAY_API_KEY" },
  settings: [{ key: "OPENGATEWAY_API_KEY", title: "OpenGateway API key", type: "secure" }],
  capabilities: ["http-status", "persistent-storage"],
  async fetchUsage(ctx) {
    let response;
    try {
      response = await ctx.http.get("https://apis.opengateway.ai/v1/credits", {
        retryPolicy: "transientIdempotent",
      });
    } catch (error) {
      if (error.transportClass === "cancelled") throw error;
      throw ctx.fail.networkFailure(
        "OpenGateway is temporarily unavailable. Check your network connection and try again later.",
      );
    }
    const message = `OpenGateway returned HTTP ${response.status}.`;
    if (response.status === 401) {
      throw ctx.fail.authenticationExpired(
        `${message} Replace your API key in CodexBar → Settings → Providers → OpenGateway, then try again.`,
      );
    }
    if (response.status === 403) {
      throw ctx.fail.permissionDenied(
        `${message} Check that the key is active and can read credits, then try again; if you changed the key, update it in CodexBar → Settings → Providers → OpenGateway.`,
      );
    }
    // The native transientIdempotent retry already honors Retry-After; an explicit retry hint
    // here would schedule a second, outer retry cycle (docs/plugins.md plugin retry contract).
    if (response.status === 429) {
      throw ctx.fail.rateLimited(`${message} OpenGateway is rate limiting requests; try again later.`);
    }
    if (response.status >= 500) {
      throw ctx.fail.providerUnavailable(`${message} OpenGateway is temporarily unavailable; try again later.`);
    }
    if (response.status !== 200) {
      throw ctx.fail.apiFailure(
        `${message} Try again later; if it persists, check your provider settings and the OpenGateway service.`,
      );
    }
    const clip = (value) => {
      const points = Array.from(value);
      return points.length <= 120 ? value : `${points.slice(0, 119).join("")}…`;
    };
    const fail = () => {
      throw ctx.fail.parseFailure("OpenGateway returned an unrecognized credits response.");
    };
    const unusable = (field) => {
      throw ctx.fail.parseFailure(`OpenGateway returned an unusable ${field}.`);
    };
    let root;
    try {
      root = JSON.parse(response.bodyText);
    } catch (error) {
      void error;
      return fail();
    }
    const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    if (!record(root)) return fail();
    const body = root;
    if (body.object !== "credits" || body.currency !== "USD") return fail();
    const number = (value, field, allowNegative = false) => {
      if (typeof value !== "number" || !Number.isFinite(value)) return unusable(field);
      if (!allowNegative && value < 0) return unusable(field);
      return value;
    };
    const timestamp = (value, field) => {
      if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      ) {
        return unusable(field);
      }
      try {
        const date = ctx.date.iso(value);
        if (!Number.isFinite(date.getTime())) return unusable(field);
        return date;
      } catch (error) {
        void error;
        return unusable(field);
      }
    };
    const balance = number(body.balance, "balance", true);
    const creditLimit = number(body.credit_limit, "credit limit");
    const available = number(body.available_balance, "available balance", true);

    const modelCredits = [];
    if (body.model_credits != null) {
      if (!Array.isArray(body.model_credits)) return fail();
      for (const raw of body.model_credits) {
        if (!record(raw)) return fail();
        if (
          !Array.isArray(raw.models) ||
          raw.models.length === 0 ||
          raw.models.some((model) => typeof model !== "string" || !model.trim())
        ) {
          return unusable("model credit models");
        }
        modelCredits.push({
          models: raw.models.map((model) => model.trim()),
          remaining: number(raw.remaining, "model credit remaining"),
          expiresAt: timestamp(raw.expires_at, "model credit expiry"),
        });
      }
    }
    if (!record(body.key)) return fail();
    if (typeof body.key.status !== "string") return unusable("key status");
    const keyStatus = body.key.status.trim();
    if (keyStatus !== "active" && keyStatus !== "suspended") return unusable("key status");
    let suspensionReason;
    if (body.key.suspension_reason != null) {
      if (typeof body.key.suspension_reason !== "string") return unusable("suspension reason");
      const trimmedReason = body.key.suspension_reason.trim();
      suspensionReason = trimmedReason ? clip(trimmedReason) : undefined;
    }

    const parseWindow = (value, field) => {
      if (value == null) return undefined;
      if (!record(value)) return fail();
      const limit = number(value.limit, `${field} limit`);
      const spent = number(value.spent, `${field} spend`);
      if (value.remaining != null) number(value.remaining, `${field} remaining`);
      let resetsAt;
      if (value.resets_at != null) resetsAt = timestamp(value.resets_at, `${field} reset`);
      let asOf;
      if (value.as_of != null) asOf = timestamp(value.as_of, `${field} timestamp`);
      return { limit, spent, resetsAt, asOf };
    };
    let spendingAsOf;
    let daily;
    let weekly;
    let monthly;
    if (body.key.spending_limit != null) {
      const spending = body.key.spending_limit;
      if (!record(spending)) return fail();
      if (
        spending.enforcement != null &&
        (typeof spending.enforcement !== "string" || !["hard", "soft", "none"].includes(spending.enforcement))
      ) {
        return unusable("spending limit enforcement");
      }
      if (spending.as_of != null) spendingAsOf = timestamp(spending.as_of, "spending limit timestamp");
      daily = parseWindow(spending.daily, "daily limit");
      weekly = parseWindow(spending.weekly, "weekly limit");
      monthly = parseWindow(spending.monthly, "monthly limit");
    }
    const positive = (window) => window !== undefined && window.limit > 0;
    const now = ctx.date.now();
    const pad = (value) => String(value).padStart(2, "0");
    const dateKey = (date, utc) =>
      utc
        ? `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
        : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const localToday = dateKey(now, false);
    const utcDayKey = dateKey(
      _nullishCoalesce(
        _nullishCoalesce(spendingAsOf, () => _optionalChain([daily, "optionalAccess", (_) => _.asOf])),
        () => now,
      ),
      true,
    );
    const estimateToday = () => {
      const scopeFor = () => {
        const secret = ctx.settings.getSecret("OPENGATEWAY_API_KEY");
        const key = typeof secret === "string" ? secret : "";
        if (!key) return "default";
        const hash = (salt) => {
          let value = 0x811c9dc5;
          const input = `${salt}${key}`;
          for (let index = 0; index < input.length; index += 1) {
            value ^= input.charCodeAt(index);
            value = Math.imul(value, 0x01000193) >>> 0;
          }
          return value.toString(16).padStart(8, "0");
        };
        return `${hash("opengateway-scope-a:")}${hash("opengateway-scope-b:")}`;
      };
      const read = () => {
        try {
          const raw = ctx.storage.get("opengateway.today");
          if (typeof raw !== "string" || !raw.trim()) return undefined;
          const parsed = JSON.parse(raw);
          if (!record(parsed)) return undefined;
          if (
            typeof parsed.scope !== "string" ||
            !parsed.scope ||
            typeof parsed.day !== "string" ||
            typeof parsed.estimate !== "number" ||
            typeof parsed.lastAvailable !== "number"
          ) {
            return undefined;
          }
          if (!Number.isFinite(parsed.estimate) || parsed.estimate < 0 || !Number.isFinite(parsed.lastAvailable)) {
            return undefined;
          }
          return {
            scope: parsed.scope,
            day: parsed.day,
            estimate: parsed.estimate,
            lastAvailable: parsed.lastAvailable,
          };
        } catch (error) {
          void error;
          return undefined;
        }
      };
      const scope = scopeFor();
      const previous = read();
      let estimate = 0;
      if (previous && previous.scope === scope && previous.day === localToday) {
        const delta = previous.lastAvailable - available;
        estimate = previous.estimate + (Number.isFinite(delta) && delta > 0 ? delta : 0);
        if (!Number.isFinite(estimate) || estimate < 0) estimate = previous.estimate;
      }
      try {
        ctx.storage.set(
          "opengateway.today",
          JSON.stringify({ scope, day: localToday, estimate, lastAvailable: available }),
        );
      } catch (error) {
        void error;
      }
      return estimate;
    };
    const exactDaily = positive(daily) ? daily : undefined;
    const todayCost = exactDaily ? exactDaily.spent : estimateToday();
    const estimated = exactDaily === undefined;
    const spendDay = exactDaily ? utcDayKey : localToday;

    const balanceRows = [{ label: "Balance", value: clip(ctx.format.usd(available)) }];
    if (balance !== available) {
      balanceRows.push({ label: "General balance", value: clip(ctx.format.usd(balance)) });
    }
    if (creditLimit > 0) {
      balanceRows.push({ label: "Credit line", value: clip(ctx.format.usd(creditLimit)) });
    }
    const keyRows = [{ label: "Key status", value: keyStatus }];
    if (suspensionReason) keyRows.push({ label: "Suspension reason", value: suspensionReason });
    const creditSlots = Math.max(0, 24 - balanceRows.length - keyRows.length);
    for (const credit of modelCredits.slice(0, creditSlots)) {
      balanceRows.push({
        label: "Model credits",
        value: clip(`${ctx.format.usd(credit.remaining)} · Expires ${credit.expiresAt.toISOString().slice(0, 10)}`),
        secondaryValue: clip(credit.models.join(", ")),
      });
    }
    balanceRows.push(...keyRows);
    const spendRows = [
      {
        label: estimated ? "Estimated spend today" : "Spent today (UTC)",
        value: clip(ctx.format.usd(todayCost)),
      },
    ];
    const limitRow = (label, window) => {
      if (!positive(window)) return;
      spendRows.push({
        label,
        value: clip(`${ctx.format.usd(window.spent)} of ${ctx.format.usd(window.limit)}`),
        progress: Math.min(1, window.spent / window.limit),
        usageValue: window.spent,
      });
    };
    limitRow("Daily limit", daily);
    limitRow("Weekly limit", weekly);
    limitRow("Monthly limit", monthly);
    const rateWindow = (window, windowMinutes) => {
      if (!positive(window)) return null;
      const result = {
        usedPercent: ctx.pct(window.spent, window.limit),
        resetDescription: `${ctx.format.usd(window.spent)} / ${ctx.format.usd(window.limit)}`,
      };
      if (windowMinutes !== undefined) result.windowMinutes = windowMinutes;
      if (window.resetsAt) result.resetsAt = window.resetsAt;
      return result;
    };
    const primary = rateWindow(daily, 1440);
    const secondary = rateWindow(weekly, 10080);
    const tertiary = rateWindow(monthly);
    const cost = exactDaily
      ? {
          used: exactDaily.spent,
          limit: exactDaily.limit,
          currency: "USD",
          period: "Daily limit",
          resetsAt: _nullishCoalesce(exactDaily.resetsAt, () => ctx.date.nextDailyReset("UTC", 0)),
        }
      : null;
    return {
      primary,
      secondary,
      tertiary,
      cost,
      costUsage: {
        currency: "USD",
        historyDays: 1,
        windowEnd: spendDay,
        entries: [
          {
            date: spendDay,
            inputTokens: 0,
            outputTokens: 0,
            requests: 0,
            cost: todayCost,
            ...(estimated ? { estimatedCost: todayCost } : {}),
          },
        ],
      },
      details: [
        { title: "Balance", rows: balanceRows },
        { title: "Spend", rows: spendRows },
      ],
      identity: { loginMethod: "API key" },
      dataConfidence: "exact",
    };
  },
});
