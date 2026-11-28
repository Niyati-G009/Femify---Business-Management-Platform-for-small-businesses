// ============================================================================
// FEMIFY — FRONTEND APP
// Vanilla JS, hash-based router. All data comes from the Flask backend.
// ============================================================================

const CONFIG = {
  API_BASE_URL: window.FEMIFY_API_BASE_URL ?? "",
  CLERK_PUBLISHABLE_KEY: window.FEMIFY_CLERK_PUBLISHABLE_KEY || "",
};

const state = {
  demoMode: false,
  authToken: null,
  business: null,
  clerk: null,
  clerkSessionId: null,
  authRedirectInProgress: false,
  currentImportType: "customers",
  lastPreview: null,
  chatHistory: [],
};

// ============================================================================
// CLERK USER ID
// ============================================================================
function getClerkUserId() {
  return state.clerk?.user?.id || window.Clerk?.user?.id || null;
}

// ============================================================================
// HTML ESCAPING
// ============================================================================
function esc(value) {
  if (value === null || value === undefined) return "";
  const div = document.createElement("div");
  div.textContent = String(value);
  return div.innerHTML;
}
function escAttr(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ============================================================================
// TOASTS
// ============================================================================
function toast(message, type = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

// ============================================================================
// MODALS
// ============================================================================
function openModal(id) {
  const backdrop = document.getElementById("modal-backdrop");
  if (!backdrop) return;
  backdrop.classList.remove("hidden");
  backdrop.querySelectorAll(".modal").forEach((m) => {
    m.classList.remove("open");
    m.classList.add("hidden");
  });
  const target = document.getElementById(id);
  if (target) {
    target.classList.remove("hidden");
    target.classList.add("open");
  }
}

function closeModal() {
  const backdrop = document.getElementById("modal-backdrop");
  if (!backdrop) return;
  backdrop.classList.add("hidden");
  backdrop.querySelectorAll(".modal").forEach((m) => {
    m.classList.remove("open");
    m.classList.add("hidden");
  });
  const preview = document.getElementById("modal-import-preview");
  if (preview) {
    preview.classList.add("hidden");
    preview.innerHTML = "";
  }
  const confirmBtn = document.getElementById("modal-btn-confirm-import");
  if (confirmBtn) confirmBtn.classList.add("hidden");
  state.lastPreview = null;
}

// ============================================================================
// API HELPER
// ============================================================================
async function api(path, { method = "GET", body, isForm = false, auth = true } = {}) {
  const headers = {};
  if (!isForm) headers["Content-Type"] = "application/json";
  if (auth && state.authToken) headers["Authorization"] = `Bearer ${state.authToken}`;

  let url = `${CONFIG.API_BASE_URL}${path}`;
  if (state.demoMode) {
    url += (url.includes("?") ? "&" : "?") + "demo=true";
  }

  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: isForm ? body : body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    toast("Couldn't reach the server. Is the backend running?", "error");
    throw err;
  }

  let json;
  try {
    json = await res.json();
  } catch {
    json = { success: false, error: "Unexpected server response" };
  }

  if (!res.ok || json.success === false) {
    const msg = json.error || `Request failed (${res.status})`;
    if (!/No business found/i.test(msg)) {
      toast(msg, "error");
    }
    throw new Error(msg);
  }
  return json.data !== undefined ? json.data : json;
}

// ============================================================================
// ROUTER
// ============================================================================
const PUBLIC_ROUTES = ["landing", "login", "register", "oauth-callback"];

function currentRoute() {
  const hash = window.location.hash.replace(/^#\//, "") || "";
  return hash.split("/")[0] || "landing";
}

async function router() {
  const route = currentRoute();
  const authed = !!state.authToken || state.demoMode;

  if (!PUBLIC_ROUTES.includes(route) && !authed) {
    window.location.hash = "#/login";
    return;
  }

  if (authed && !state.demoMode && state.business === null && route !== "business-setup") {
    try {
      state.business = await api("/api/business/profile");
      const nameEl = document.getElementById("nav-business-name");
      if (nameEl) nameEl.textContent = state.business.business_name || "";
    } catch (err) {
      if (String(err.message || "").includes("No business found")) {
        state.business = false;
      }
    }
  }

  if (authed && PUBLIC_ROUTES.includes(route)) {
    const target = state.business && state.business !== false
      ? "#/dashboard"
      : "#/business-setup";
    window.location.hash = target;
    return;
  }

  if (authed && !state.demoMode && state.business === false && route !== "business-setup") {
    window.location.hash = "#/business-setup";
    return;
  }

  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  const target =
    document.getElementById(`view-${route}`) ||
    document.getElementById("view-landing");
  if (target) target.classList.add("active");

  const appNav = document.getElementById("app-nav");
  if (appNav) {
    appNav.classList.toggle(
      "hidden",
      !authed || route === "business-setup" || PUBLIC_ROUTES.includes(route)
    );
  }

  document.querySelectorAll(".nav-links a").forEach((a) => {
    a.classList.toggle("active", a.dataset.nav === route);
  });
  window.scrollTo(0, 0);

  try {
    if (route === "dashboard") await loadDashboard();
    else if (route === "products") await loadTable("products");
    else if (route === "inventory") await loadTable("inventory");
    else if (route === "customers") await loadCustomersTable();
    else if (route === "orders") await loadOrdersTable();
    else if (route === "expenses") await loadTable("expenses");
    else if (route === "analytics") await loadAnalytics();
    else if (route === "recommendations") await loadRecommendations();
    else if (route === "profile") await loadProfile();
    else if (route === "oauth-callback");
  } catch (err) {
    console.error("Route load failed:", err);
  }
}
window.addEventListener("hashchange", router);

// ============================================================================
// CLERK INITIALIZATION
// ============================================================================
function clerkDomainFromKey(publishableKey) {
  try {
    const b64 = publishableKey.replace(/^pk_(test|live)_/, "");
    const decoded = atob(b64);
    return decoded.replace(/\$$/, "");
  } catch {
    return null;
  }
}

function loadScriptOnce(src, attrs = {}) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing && existing.dataset.loaded === "true") return resolve();

    const s = existing || document.createElement("script");
    s.src = src;
    s.async = false;
    s.crossOrigin = "anonymous";
    Object.entries(attrs).forEach(([k, v]) => s.setAttribute(k, v));
    s.addEventListener("load", () => {
      s.dataset.loaded = "true";
      resolve();
    });
    s.addEventListener("error", () => reject(new Error(`Failed to load ${src}`)));
    if (!existing) document.head.appendChild(s);
  });
}

function showFallbackForms() {
  document
    .querySelectorAll("#form-fallback-login, #form-fallback-register")
    .forEach((form) => form.classList.remove("hidden"));
}

function hideFallbackForms() {
  document
    .querySelectorAll("#form-fallback-login, #form-fallback-register")
    .forEach((form) => form.classList.add("hidden"));
}

async function initClerk() {
  const key = CONFIG.CLERK_PUBLISHABLE_KEY;
  if (!key) {
    console.warn("Femify: Clerk publishable key missing. Showing fallback forms.");
    showFallbackForms();
    return false;
  }

  const domain = clerkDomainFromKey(key);
  if (!domain) {
    console.warn("Femify: could not decode Clerk publishable key. Showing fallback forms.");
    showFallbackForms();
    return false;
  }

  try {
    await loadScriptOnce(
      `https://${domain}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`,
      { "data-clerk-publishable-key": key }
    );

    if (!window.Clerk) throw new Error("window.Clerk is not defined after load");

    await window.Clerk.load({ publishableKey: key });
    state.clerk = window.Clerk;

    const signinMount = document.getElementById("clerk-signin-mount");
    const signupMount = document.getElementById("clerk-signup-mount");
    if (signinMount) signinMount.style.display = "none";
    if (signupMount) signupMount.style.display = "none";

    showFallbackForms();

    let hasRoutedForThisSession = false;

    const syncSession = async (session) => {
      if (!session) {
        state.authToken = null;
        state.clerkSessionId = null;
        hasRoutedForThisSession = false;
        return;
      }
      state.authToken = await session.getToken();
      state.clerkSessionId = session.id;

      if (!hasRoutedForThisSession) {
        hasRoutedForThisSession = true;
        await afterLogin();
      }
    };

    window.Clerk.addListener(({ session }) => {
      syncSession(session).catch((e) => console.error("Clerk session update:", e));
    });

    if (window.Clerk.session) {
      try {
        await syncSession(window.Clerk.session);
      } catch (e) {
        console.error("Initial session sync failed:", e);
      }
    }
    console.log("Femify: Clerk initialized.");
    return true;
  } catch (err) {
    console.error("Clerk init failed:", err);
    showFallbackForms();
    return false;
  }
}

async function afterLogin() {
  if (!state.authToken) return;

  try {
    state.business = await api("/api/business/profile");
    const nameEl = document.getElementById("nav-business-name");
    if (nameEl) nameEl.textContent = state.business.business_name || "";
  } catch (err) {
    const msg = String(err.message || "");
    if (msg.includes("No business found")) {
      state.business = false;
    } else {
      console.error("afterLogin: business fetch failed:", err);
      return;
    }
  }

  if (currentRoute() === "business-setup") return;

  const target = state.business && state.business !== false
    ? "#/dashboard"
    : "#/business-setup";

  if (window.location.hash !== target) {
    window.location.hash = target;
  }
  router();
}

// ============================================================================
// LANDING / NAV EVENTS
// ============================================================================
const getStartedBtn = document.getElementById("btn-get-started");
if (getStartedBtn) getStartedBtn.addEventListener("click", () => (window.location.hash = "#/register"));

const seeDemoBtn = document.getElementById("btn-see-demo");
if (seeDemoBtn) seeDemoBtn.addEventListener("click", () => {
  state.demoMode = true;
  const nameEl = document.getElementById("nav-business-name");
  if (nameEl) nameEl.textContent = "Femify Boutique (Demo)";
  window.location.hash = "#/dashboard";
  toast("You're viewing seeded demo data — read only.", "info");
});

const navToggle = document.getElementById("nav-toggle");
if (navToggle) navToggle.addEventListener("click", () => {
  document.getElementById("nav-links")?.classList.toggle("open");
});

const navAvatar = document.getElementById("nav-avatar");
if (navAvatar) navAvatar.addEventListener("click", () => {
  document.getElementById("nav-dropdown")?.classList.toggle("hidden");
});

const logoutBtn = document.getElementById("btn-logout");
if (logoutBtn) logoutBtn.addEventListener("click", () => {
  state.authToken = null;
  state.clerkSessionId = null;
  state.demoMode = false;
  state.business = null;
  localStorage.removeItem("femify_fallback_session");
  if (state.clerk) state.clerk.signOut();
  window.location.hash = "#/";
});

// ============================================================================
// GOOGLE OAUTH
// ============================================================================
async function startGoogleOAuth(buttonEl) {
  if (!state.clerk) {
    toast("Still initializing — please wait a moment and try again.", "info");
    return;
  }

  const originalText = buttonEl?.textContent?.trim();
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = "Redirecting to Google…";
  }

  const isRegisterPage =
    document.getElementById("view-register")?.classList.contains("active") ||
    location.hash.includes("register");

  const method = isRegisterPage ? "signUp" : "signIn";

  try {
    await state.clerk.client[method].authenticateWithRedirect({
      strategy: "oauth_google",
      redirectUrl: window.location.origin + "/#/oauth-callback",
      redirectUrlComplete: window.location.origin + "/#/oauth-callback",
    });
  } catch (err) {
    console.error("Google sign-in failed:", err);
    const msg =
      err?.errors?.[0]?.longMessage ||
      err?.errors?.[0]?.message ||
      err.message ||
      "Could not start Google sign-in.";
    toast(msg, "error");
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = originalText || "Continue with Google";
    }
  }
}

document.getElementById("btn-google-login")?.addEventListener("click", (e) => {
  startGoogleOAuth(e.currentTarget);
});

document.getElementById("btn-google-register")?.addEventListener("click", (e) => {
  startGoogleOAuth(e.currentTarget);
});

// ============================================================================
// REAL SIGN-UP / SIGN-IN via Clerk
// ============================================================================
const formRegister = document.getElementById("form-fallback-register");
if (formRegister) formRegister.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.clerk) {
    toast("Authentication is still initializing — please wait a moment.", "info");
    return;
  }

  const fd = new FormData(e.target);
  const firstName = (fd.get("owner_name") || "").toString().trim();
  const email = (fd.get("email") || "").toString().trim();
  const password = (fd.get("password") || "").toString();

  if (!email || !password) {
    toast("Email and password are required.", "error");
    return;
  }

  const btn = e.target.querySelector('button[type="submit"]');
  const originalText = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = "Creating account…"; }

  try {
    const signUp = await state.clerk.client.signUp.create({
      firstName: firstName || undefined,
      emailAddress: email,
      password,
    });

    console.log("[signup] after create:", {
      status: signUp.status,
      missing: signUp.missingFields,
      unverified: signUp.unverifiedFields,
      factors: signUp.supportedFirstFactors,
    });

    if (signUp.status === "complete") {
      await state.clerk.setActive({ session: signUp.createdSessionId });
      toast("Account created! Welcome to Femify.", "success");
      return;
    }

    const hasEmail = (signUp.unverifiedFields || []).includes("email_address");
    if (hasEmail || signUp.status === "missing_requirements") {
      try {
        await signUp.prepareEmailAddressVerification({ strategy: "email_code" });
      } catch (prepErr) {
        console.warn("[signup] email_code prep failed, trying email_link:", prepErr);
        await signUp.prepareEmailAddressVerification({ strategy: "email_link" });
        toast("Check your email — click the verification link to finish signing up.", "info");
        return;
      }

      const code = window.prompt(
        `We sent a 6-digit code to ${email}. Enter it below to finish creating your account:`
      );
      if (!code) { toast("Verification cancelled.", "info"); return; }

      const r = await signUp.attemptEmailAddressVerification({ code });
      if (r.status === "complete") {
        await state.clerk.setActive({ session: r.createdSessionId });
        toast("Account created! Welcome to Femify.", "success");
        return;
      }

      toast("Verification incomplete: " + r.status, "error");
      console.log("[signup] verify result:", r);
      return;
    }

    console.warn("Unhandled sign-up state:", signUp);
    toast("Sign-up blocked: " + signUp.status, "error");
  } catch (err) {
    console.error("Sign-up failed:", err);
    const msg =
      err?.errors?.[0]?.longMessage ||
      err?.errors?.[0]?.message ||
      err.message ||
      "Sign-up failed.";
    toast(msg, "error");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = originalText || "Create account"; }
  }
});

const formLogin = document.getElementById("form-fallback-login");
if (formLogin) formLogin.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.clerk) {
    toast("Authentication is still initializing — please wait a moment.", "info");
    return;
  }
  if (state.clerk.session) {
    await afterLogin();
    return;
  }

  const fd = new FormData(e.target);
  const email = (fd.get("email") || "").toString().trim();
  const password = (fd.get("password") || "").toString();

  const btn = e.target.querySelector('button[type="submit"]');
  const originalText = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = "Signing in…"; }

  try {
    const signIn = await state.clerk.client.signIn.create({
      identifier: email,
      password,
    });

    if (signIn.status === "complete") {
      await state.clerk.setActive({ session: signIn.createdSessionId });
      toast("Welcome back!", "success");
    } else {
      const factor = signIn.supportedFirstFactors?.find(
        (f) => f.strategy === "email_code" && f.emailAddressId
      );
      if (factor) {
        await signIn.prepareFirstFactor({
          strategy: "email_code",
          emailAddressId: factor.emailAddressId,
        });
        const code = window.prompt(`Enter the code sent to ${email}:`);
        if (!code) return;
        await signIn.attemptFirstFactor({ strategy: "email_code", code });
        if (signIn.status === "complete") {
          await state.clerk.setActive({ session: signIn.createdSessionId });
          toast("Signed in!", "success");
          return;
        }
      }
      toast("Sign-in incomplete: " + signIn.status, "error");
      console.log("signIn:", signIn);
    }
  } catch (err) {
    console.error("Sign-in failed:", err);
    const clerkErr = err?.errors?.[0];
    const msg = clerkErr?.longMessage || clerkErr?.message || err.message || "Sign-in failed.";
    if (clerkErr?.code === "strategy_for_user_invalid" || /verification strategy is not valid/i.test(msg)) {
      toast("This account has no password set. Please sign up again.", "error");
    } else {
      toast(msg, "error");
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = originalText || "Log in"; }
  }
});

// ============================================================================
// FORGOT PASSWORD — inline flow on the login page
// ============================================================================
const forgotPanel = document.getElementById("forgot-password-panel");
const forgotStepEmail = document.getElementById("forgot-step-email");
const forgotStepReset = document.getElementById("forgot-step-reset");
const forgotEmailInput = document.getElementById("forgot-email");
const forgotCodeInput = document.getElementById("forgot-code");
const forgotNewPasswordInput = document.getElementById("forgot-new-password");

function showForgotStep(which) {
  if (!forgotStepEmail || !forgotStepReset) return;
  if (which === "email") {
    forgotStepEmail.classList.remove("hidden");
    forgotStepReset.classList.add("hidden");
  } else {
    forgotStepEmail.classList.add("hidden");
    forgotStepReset.classList.remove("hidden");
  }
}

function closeForgot() {
  if (!forgotPanel) return;
  forgotPanel.classList.add("hidden");
  showForgotStep("email");
  if (forgotEmailInput) forgotEmailInput.value = "";
  if (forgotCodeInput) forgotCodeInput.value = "";
  if (forgotNewPasswordInput) forgotNewPasswordInput.value = "";
}

document.getElementById("link-forgot-password")?.addEventListener("click", (e) => {
  e.preventDefault();
  if (!state.clerk) {
    toast("Still initializing — please wait a moment.", "info");
    return;
  }
  forgotPanel?.classList.remove("hidden");
  showForgotStep("email");
  const loginEmail = document.querySelector('#form-fallback-login input[name="email"]');
  if (forgotEmailInput && loginEmail && loginEmail.value) {
    forgotEmailInput.value = loginEmail.value.trim();
  }
  forgotEmailInput?.focus();
});

document.getElementById("link-forgot-cancel-1")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeForgot();
});
document.getElementById("link-forgot-cancel-2")?.addEventListener("click", (e) => {
  e.preventDefault();
  closeForgot();
});

document.getElementById("btn-forgot-send-code")?.addEventListener("click", async (e) => {
  e.preventDefault();
  if (!state.clerk) { toast("Still initializing.", "info"); return; }

  const email = (forgotEmailInput?.value || "").trim();
  if (!email) {
    toast("Please enter your email address.", "error");
    forgotEmailInput?.focus();
    return;
  }

  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "Sending…";

  try {
    const signIn = await state.clerk.client.signIn.create({
      strategy: "reset_password_email_code",
      identifier: email,
    });

    console.log("[forgot] reset code sent. signIn status:", signIn.status);
    showForgotStep("reset");
    toast("Reset code sent — check your email (and spam folder).", "success");
    forgotCodeInput?.focus();
  } catch (err) {
    console.error("Forgot-password send failed:", err);
    const msg = err?.errors?.[0]?.longMessage || err?.errors?.[0]?.message || err.message || "Could not send reset code.";
    toast(msg, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Send reset code";
  }
});

document.getElementById("btn-forgot-submit")?.addEventListener("click", async (e) => {
  e.preventDefault();
  if (!state.clerk) { toast("Still initializing.", "info"); return; }

  const code = (forgotCodeInput?.value || "").trim();
  const newPassword = forgotNewPasswordInput?.value || "";

  if (!code || code.length < 6) {
    toast("Please enter the 6-digit code from your email.", "error");
    forgotCodeInput?.focus();
    return;
  }
  if (!newPassword || newPassword.length < 8) {
    toast("New password must be at least 8 characters.", "error");
    forgotNewPasswordInput?.focus();
    return;
  }

  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "Resetting…";

  try {
    const signIn = state.clerk.client.signIn;

    const result = await signIn.attemptFirstFactor({
      strategy: "reset_password_email_code",
      code,
      password: newPassword,
    });

    console.log("[forgot] reset attempt result:", result.status);

    if (result.status === "complete") {
      await state.clerk.setActive({ session: result.createdSessionId });
      toast("Password reset — you're signed in.", "success");
      closeForgot();
      return;
    }

    toast("Almost there — additional verification needed: " + result.status, "info");
    console.log("[forgot] pending status:", result);
  } catch (err) {
    console.error("Password reset failed:", err);
    const msg = err?.errors?.[0]?.longMessage || err?.errors?.[0]?.message || err.message || "Could not reset password.";
    toast(msg, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Reset password";
  }
});

// ============================================================================
// BUSINESS SETUP + AI IMPORT FLOW
// ============================================================================
const formSetup = document.getElementById("form-business-setup");
let setupAnalysis = null;

if (formSetup) formSetup.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.authToken) {
    toast("Please finish account authentication first.", "error");
    window.location.hash = "#/login";
    return;
  }
  const fd = new FormData(e.target);
  try {
    const saved = await api("/api/business/setup", {
      method: "POST",
      body: {
        owner_name: state.clerk?.user?.fullName || state.clerk?.user?.firstName || "Business Owner",
        business_name: fd.get("business_name"),
        category: fd.get("category"),
        description: fd.get("description"),
        started_on: fd.get("started_on") || null,
        email: state.clerk?.user?.primaryEmailAddress?.emailAddress || "owner@example.com",
        phone: fd.get("phone") || null,
      },
    });
    state.business = saved;
    const nameEl = document.getElementById("nav-business-name");
    if (nameEl) nameEl.textContent = saved.business_name || fd.get("business_name");
    goToSetupStep(2);
  } catch (err) {
    console.error(err);
  }
});

function goToSetupStep(step) {
  document.querySelectorAll(".setup-panel").forEach((p) => p.classList.remove("active"));
  const stepEl = document.getElementById(`setup-step-${step}`);
  if (stepEl) stepEl.classList.add("active");
  document.querySelectorAll(".step").forEach((s) => s.classList.toggle("active", Number(s.dataset.step) <= step));
}

// ============================================================================
// Setup Step 2 — three dropzones
// ============================================================================
const batchAnalyze = document.getElementById("btn-analyze-import");
const batchStatus  = document.getElementById("setup-ai-status");

const setupSlots = {
  sales:    { files: [], dropzone: document.getElementById("dropzone-sales"),    input: document.getElementById("input-sales"),    list: document.getElementById("list-sales") },
  products: { files: [], dropzone: document.getElementById("dropzone-products"), input: document.getElementById("input-products"), list: document.getElementById("list-products") },
  expenses: { files: [], dropzone: document.getElementById("dropzone-expenses"), input: document.getElementById("input-expenses"), list: document.getElementById("list-expenses") },
};

function renderSlotFiles(slotKey) {
  const slot = setupSlots[slotKey];
  if (!slot?.list) return;
  if (!slot.files.length) {
    slot.list.innerHTML = "";
    slot.list.classList.add("hidden");
    return;
  }
  slot.list.classList.remove("hidden");
  slot.list.innerHTML = slot.files.map((f, i) => `
    <span class="file-chip">
      ${esc(f.name)}
      <button type="button" data-remove="${slotKey}:${i}" title="Remove">&times;</button>
    </span>
  `).join("");
}

function refreshAnalyzeButton() {
  const hasSales = setupSlots.sales.files.length > 0;
  if (batchAnalyze) batchAnalyze.disabled = !hasSales;
}

function addFilesToSlot(slotKey, fileList) {
  const slot = setupSlots[slotKey];
  if (!slot) return;
  for (const file of Array.from(fileList || [])) {
    if (!/\.(csv|xlsx|xls)$/i.test(file.name)) continue;
    if (!slot.files.some((f) => f.name === file.name && f.size === file.size)) {
      slot.files.push(file);
    }
  }
  renderSlotFiles(slotKey);
  refreshAnalyzeButton();
}

Object.entries(setupSlots).forEach(([slotKey, slot]) => {
  if (!slot.dropzone || !slot.input) return;

  document.querySelectorAll(`[data-browse="${slot.input.id}"]`).forEach((btn) => {
    btn.addEventListener("click", () => slot.input.click());
  });

  slot.input.addEventListener("change", () => {
    addFilesToSlot(slotKey, slot.input.files);
    slot.input.value = "";
  });

  ["dragover", "dragenter"].forEach((evt) =>
    slot.dropzone.addEventListener(evt, (e) => { e.preventDefault(); slot.dropzone.classList.add("drag-over"); })
  );
  ["dragleave", "drop"].forEach((evt) =>
    slot.dropzone.addEventListener(evt, (e) => { e.preventDefault(); slot.dropzone.classList.remove("drag-over"); })
  );
  slot.dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files) addFilesToSlot(slotKey, e.dataTransfer.files);
  });
});

document.getElementById("setup-step-2")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-remove]");
  if (!btn) return;
  const [slotKey, idxStr] = btn.dataset.remove.split(":");
  const idx = Number(idxStr);
  const slot = setupSlots[slotKey];
  if (slot) {
    slot.files.splice(idx, 1);
    renderSlotFiles(slotKey);
    refreshAnalyzeButton();
  }
});

if (batchAnalyze) {
  batchAnalyze.addEventListener("click", async () => {
    const salesFiles = setupSlots.sales.files;
    if (!salesFiles.length) {
      toast("Please upload at least your sales log to continue.", "error");
      return;
    }

    batchAnalyze.disabled = true;
    batchAnalyze.textContent = "AI is analyzing…";
    if (batchStatus) {
      batchStatus.classList.remove("hidden");
      batchStatus.innerHTML = `
        <strong>Femify AI is working</strong>
        <p class="dropzone-sub">Reading file structure, identifying the business data type, matching columns and validating rows…</p>`;
    }

    const form = new FormData();
    salesFiles.forEach((f) => form.append("files", f, `sales::${f.name}`));
    setupSlots.products.files.forEach((f) => form.append("files", f, `products::${f.name}`));
    setupSlots.expenses.files.forEach((f) => form.append("files", f, `expenses::${f.name}`));

    try {
      setupAnalysis = await api("/api/upload/analyze", { method: "POST", body: form, isForm: true });
      renderSetupAnalysis(setupAnalysis);
    } catch (err) {
      if (batchStatus) batchStatus.innerHTML = `<p>Analysis failed: ${esc(err.message)}</p>`;
    } finally {
      batchAnalyze.disabled = false;
      batchAnalyze.textContent = "Analyze & prepare data";
    }
  });
}

document.getElementById("btn-skip-inline")?.addEventListener("click", () => {
  document.getElementById("btn-skip-import")?.click();
});

const backSetup = document.getElementById("btn-back-setup-1");
if (backSetup) backSetup.addEventListener("click", () => goToSetupStep(1));

function renderSetupAnalysis(result) {
  const summaryEl = document.getElementById("setup-import-summary");
  if (!summaryEl) return;
  summaryEl.classList.remove("hidden");
  const totals = result.summary || {};
  summaryEl.innerHTML = `
    <h3>AI import plan</h3>
    <div class="import-summary">
      <span class="pill valid">${totals.valid || 0} rows ready</span>
      <span class="pill duplicate">${totals.duplicate || 0} duplicates</span>
      <span class="pill invalid">${totals.invalid || 0} rows need attention</span>
    </div>
    <div class="preview-table-scroll"><table class="data-table"><thead><tr><th>File</th><th>Detected table</th><th>Rows</th><th>Status</th></tr></thead><tbody>
    ${(result.files || []).map(f => `<tr><td>${esc(f.filename)}</td><td><strong>${esc(f.data_type)}</strong></td><td>${f.total_rows}</td><td>${f.summary.valid} ready${f.summary.invalid ? `, ${f.summary.invalid} invalid` : ""}</td></tr>`).join("")}
    </tbody></table></div>
    <p class="dropzone-sub">Review the detected table assignments above. Femify will import valid rows into Customers, Products, Orders, Inventory and Expenses and create missing customer records referenced by orders.</p>
    <button class="btn btn-primary btn-block" id="btn-confirm-batch-import">Import analyzed data & finish setup</button>`;
  document.getElementById("btn-confirm-batch-import")?.addEventListener("click", confirmBatchImport);
  if (batchStatus) batchStatus.innerHTML = `<strong>Analysis complete</strong><p class="dropzone-sub">Your files have been mapped to the correct Femify tables. Nothing has been imported yet.</p>`;
}

async function confirmBatchImport() {
  if (!setupAnalysis?.files?.length) {
    goToSetupStep(3);
    return;
  }
  const btn = document.getElementById("btn-confirm-batch-import");
  if (btn) { btn.disabled = true; btn.textContent = "Importing…"; }
  try {
    const result = await api("/api/upload/confirm-batch", {
      method: "POST",
      body: { files: setupAnalysis.files },
    });
    const final = document.getElementById("setup-final-summary");
    if (final) {
      final.innerHTML = `<div class="import-summary"><span class="pill valid">${result.total_inserted} records imported</span></div><ul>${Object.entries(result.inserted_by_type || {}).map(([k,v]) => `<li><strong>${esc(k)}</strong>: ${v} record(s)</li>`).join("")}</ul><p class="dropzone-sub">Your dashboard is now ready. You can continue importing or editing data from the main app.</p>`;
    }
    goToSetupStep(3);
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = "Import analyzed data & finish setup"; }
  }
}

const enterDashboard = document.getElementById("btn-enter-dashboard");
if (enterDashboard) enterDashboard.addEventListener("click", () => {
  window.location.hash = "#/dashboard";
});

const skipImport = document.getElementById("btn-skip-import");
if (skipImport) skipImport.addEventListener("click", () => {
  goToSetupStep(3);
  const final = document.getElementById("setup-final-summary");
  if (final) {
    final.innerHTML = `
      <div class="import-summary">
        <span class="pill valid">Setup complete</span>
      </div>
      <p class="dropzone-sub">
        You skipped data import. You can add customers, products, orders, and expenses
        from your dashboard at any time. The "+ Import Data" button on every page
        lets you bring in spreadsheets whenever you're ready.
      </p>`;
  }
});

// ============================================================================
// SINGLE-FILE IMPORT MODAL
// ============================================================================
function wireImportZone({ tabsId, dropzoneId, fileInputId, browseBtnId, previewId, context }) {
  const tabsEl = document.getElementById(tabsId), dropzone = document.getElementById(dropzoneId),
        fileInput = document.getElementById(fileInputId), browseBtn = document.getElementById(browseBtnId),
        previewEl = document.getElementById(previewId);
  if (!tabsEl || !dropzone || !fileInput || !browseBtn || !previewEl) return;

  tabsEl.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => {
    tabsEl.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    tab.classList.add("active");
    state.currentImportType = tab.dataset.type;
    previewEl.classList.add("hidden");
    previewEl.innerHTML = "";
  }));
  browseBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => fileInput.files[0] && handleFileSelected(fileInput.files[0], previewEl, context));
  ["dragover","dragenter"].forEach(evt => dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.add("drag-over"); }));
  ["dragleave","drop"].forEach(evt => dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.remove("drag-over"); }));
  dropzone.addEventListener("drop", e => { const f = e.dataTransfer.files[0]; if (f) handleFileSelected(f, previewEl, context); });
}

async function handleFileSelected(file, previewEl, context) {
  const dataType = state.currentImportType;
  const form = new FormData();
  form.append("file", file);
  form.append("data_type", dataType);
  previewEl.classList.remove("hidden");
  previewEl.innerHTML = `<p>Analyzing and mapping "${esc(file.name)}"…</p>`;
  try {
    const preview = await api(`/api/upload/preview?data_type=${dataType}`, { method: "POST", body: form, isForm: true });
    state.lastPreview = { context, data: preview };
    renderImportPreview(preview, previewEl, context);
  } catch {
    previewEl.innerHTML = `<p>Couldn't read that file.</p>`;
  }
}

function renderImportPreview(preview, previewEl, context) {
  const { summary, valid_rows, invalid_rows, unmapped_columns } = preview;
  const cols = valid_rows[0] ? Object.keys(valid_rows[0].data) : [];
  previewEl.innerHTML = `
    <div class="import-summary">
      <span class="pill valid">${summary.valid} ready</span>
      <span class="pill duplicate">${summary.duplicate} duplicates</span>
      <span class="pill invalid">${summary.invalid} errors</span>
    </div>
    ${unmapped_columns.length ? `<p class="dropzone-sub">Ignored columns: ${esc(unmapped_columns.join(", "))}</p>` : ""}
    <div class="preview-table-scroll"><table class="data-table"><thead><tr>${cols.map(c => `<th>${esc(c.replace(/_/g, " "))}</th>`).join("")}</tr></thead><tbody>
    ${valid_rows.slice(0, 25).map(r => `<tr>${cols.map(c => `<td>${esc(r.data[c] ?? "")}</td>`).join("")}</tr>`).join("")}
    </tbody></table></div>
    ${invalid_rows.length ? `<p class="dropzone-sub" style="margin-top:.75rem;color:var(--danger)">${invalid_rows.length} row(s) skipped — e.g. row ${esc(invalid_rows[0].row)}: ${esc(invalid_rows[0].errors[0])}</p>` : ""}`;
  if (context === "modal") {
    document.getElementById("modal-btn-confirm-import")?.classList.toggle("hidden", summary.valid === 0);
  }
}

async function confirmImport(context) {
  const preview = state.lastPreview?.data;
  if (!preview || !preview.valid_rows.length) { toast("Nothing valid to import yet.", "error"); return; }
  try {
    const result = await api("/api/upload/confirm", {
      method: "POST",
      body: { data_type: preview.data_type, rows: preview.valid_rows },
    });
    toast(`Successfully imported ${result.inserted} ${preview.data_type} record(s).`, "success");
    if (context === "modal") closeModal();
    router();
  } catch {}
}

wireImportZone({
  tabsId: "modal-import-tabs",
  dropzoneId: "modal-dropzone",
  fileInputId: "modal-file-input",
  browseBtnId: "modal-btn-browse",
  previewId: "modal-import-preview",
  context: "modal",
});
const confirmModalImportBtn = document.getElementById("modal-btn-confirm-import");
if (confirmModalImportBtn) confirmModalImportBtn.addEventListener("click", () => confirmImport("modal"));

document.querySelectorAll("[data-open-import]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (state.demoMode) {
      toast("Demo mode is read-only. Sign up to import your own data.", "error");
      return;
    }
    openModal("modal-import");
  });
});
document.querySelectorAll("[data-close-modal]").forEach((el) => {
  el.addEventListener("click", closeModal);
});
document.getElementById("modal-backdrop")?.addEventListener("click", (e) => {
  if (e.target.id === "modal-backdrop") closeModal();
});

// ============================================================================
// RECORD MODALS
// ============================================================================
const RECORD_FIELDS = {
  products: [
    { name: "product_name", label: "Product name", type: "text", required: true },
    { name: "category", label: "Category", type: "text" },
    { name: "cost_price", label: "Cost price", type: "number", step: "0.01" },
    { name: "selling_price", label: "Selling price", type: "number", step: "0.01", required: true },
    { name: "status", label: "Status", type: "select", options: ["Active", "Inactive", "Discontinued"] },
  ],
  inventory: [
    { name: "item_name", label: "Item name", type: "text", required: true },
    { name: "category", label: "Category", type: "text" },
    { name: "unit", label: "Unit", type: "text" },
    { name: "quantity_available", label: "Quantity available", type: "number", required: true },
    { name: "reorder_level", label: "Reorder level", type: "number" },
  ],
  customers: [
    { name: "customer_name", label: "Customer name", type: "text", required: true },
    { name: "phone", label: "Phone", type: "text" },
    { name: "email", label: "Email", type: "email" },
    { name: "city", label: "City", type: "text" },
    { name: "customer_type", label: "Customer type", type: "select", options: ["New", "Returning", "Loyal"] },
  ],
  orders: [
    { name: "customer_id", label: "Customer", type: "customer-select", required: true },
    { name: "product_id", label: "Select item", type: "product-select", required: true },
    { name: "quantity", label: "Quantity", type: "number", min: "1", step: "1", required: true },
    { name: "order_date", label: "Order date", type: "date" },
    { name: "delivery_date", label: "Delivery date", type: "date" },
    { name: "total_amount", label: "Total amount", type: "number", step: "0.01", required: true },
    { name: "payment_status", label: "Payment status", type: "select", options: ["Pending", "Paid", "Refunded", "Failed"] },
    { name: "order_status", label: "Order status", type: "select", options: ["Processing", "Confirmed", "Shipped", "Delivered", "Cancelled"] },
    { name: "special_instructions", label: "Special instructions", type: "text" },
  ],
  expenses: [
    { name: "expense_name", label: "Expense name", type: "text", required: true },
    { name: "category", label: "Category", type: "text" },
    { name: "amount", label: "Amount", type: "number", step: "0.01", required: true },
    { name: "expense_date", label: "Date", type: "date" },
    { name: "payment_mode", label: "Payment mode", type: "select", options: ["Cash", "Card", "UPI", "Bank Transfer", "Other"] },
    { name: "payment_status", label: "Payment status", type: "select", options: ["Paid", "Pending"] },
  ],
};
let activeRecordResource = null;
let activeRecordId = null;

document.querySelectorAll("[data-open-record-modal]").forEach((btn) =>
  btn.addEventListener("click", () => {
    if (state.demoMode) { toast("Demo mode is read-only. Sign up to add your own records.", "error"); return; }
    openRecordModal(btn.dataset.openRecordModal, null);
  })
);

async function openRecordModal(resource, existing) {
  activeRecordResource = resource;
  activeRecordId = existing ? existing.id : null;
  const titleEl = document.getElementById("modal-record-title");
  if (titleEl) titleEl.textContent = existing ? "Edit record" : "Add record";

  const form = document.getElementById("form-record");
  if (!form) return;

  const fields = RECORD_FIELDS[resource] || [];

  let customerOptions = [];
  let productOptions = [];
  if (resource === "orders") {
    [customerOptions, productOptions] = await Promise.all([
      api("/api/customers").catch(() => []),
      api("/api/products").catch(() => []),
    ]);
  }

  form.innerHTML = fields.map((f) => {
    const defaultVal = f.name === "quantity" ? 1 : "";
    const val = existing?.data?.[f.name] ?? defaultVal;

    if (f.type === "customer-select") {
      if (!customerOptions.length) {
        return `<label>${f.label}
          <select name="${f.name}" ${f.required ? "required" : ""} disabled>
            <option value="">No customers yet — add one first</option>
          </select>
        </label>`;
      }
      return `<label>${f.label}
        <select name="${f.name}" ${f.required ? "required" : ""}>
          <option value="">Select a customer…</option>
          ${customerOptions.map((c) => `<option value="${c.customer_id}" ${val === c.customer_id ? "selected" : ""}>${esc(c.customer_name)}${c.phone ? " — " + esc(c.phone) : ""}</option>`).join("")}
        </select>
      </label>`;
    }

    if (f.type === "product-select") {
      const selectedProdId = val || existing?.data?.items?.[0]?.product_id || "";
      if (!productOptions.length) {
        return `<label>${f.label}
          <select name="${f.name}" ${f.required ? "required" : ""} disabled>
            <option value="">No products yet — add one first</option>
          </select>
        </label>`;
      }
      return `<label>${f.label}
        <select name="${f.name}" ${f.required ? "required" : ""}>
          <option value="">Select an item…</option>
          ${productOptions.map((p) => `<option value="${escAttr(p.product_id)}" data-price="${escAttr(p.selling_price ?? "")}" ${String(selectedProdId) === String(p.product_id) ? "selected" : ""}>${esc(p.product_name)}${p.selling_price != null ? ` — ₹${esc(p.selling_price)}` : ""}</option>`).join("")}
        </select>
      </label>`;
    }

    if (f.type === "select") {
      return `<label>${f.label}
        <select name="${f.name}" ${f.required ? "required" : ""}>
          ${f.options.map((o) => `<option value="${o}" ${val === o ? "selected" : ""}>${o}</option>`).join("")}
        </select>
      </label>`;
    }

    const minAttr = f.min !== undefined ? `min="${f.min}"` : "";
    const stepAttr = f.step ? `step="${f.step}"` : "";
    return `<label>${f.label}
      <input type="${f.type}" name="${f.name}" ${minAttr} ${stepAttr} value="${escAttr(val)}" ${f.required ? "required" : ""} />
    </label>`;
  }).join("") + `<button type="submit" class="btn btn-primary btn-block">Save</button>`;

  openModal("modal-record");

  if (resource === "orders") {
    const prodSelect = form.querySelector('select[name="product_id"]');
    const qtyInput = form.querySelector('input[name="quantity"]');
    const totalInput = form.querySelector('input[name="total_amount"]');

    const syncTotal = () => {
      const price = Number(prodSelect?.selectedOptions[0]?.dataset?.price);
      const qty = Math.max(1, Number(qtyInput?.value) || 1);
      if (totalInput && !Number.isNaN(price) && price > 0) {
        totalInput.value = (price * qty).toFixed(2);
      }
    };

    prodSelect?.addEventListener("change", syncTotal);
    qtyInput?.addEventListener("input", syncTotal);
  }
}

const formRecord = document.getElementById("form-record");
if (formRecord) formRecord.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const body = Object.fromEntries(fd.entries());
  try {
    if (activeRecordId) {
      await api(`/api/${activeRecordResource}/${activeRecordId}`, { method: "PUT", body });
    } else {
      await api(`/api/${activeRecordResource}`, { method: "POST", body });
    }
    toast("Saved.", "success");
    closeModal();
    router();
  } catch {}
});

async function deleteRecord(resource, id) {
  if (state.demoMode) { toast("Demo mode is read-only.", "error"); return; }
  if (!confirm("Delete this record? This can't be undone.")) return;
  try {
    await api(`/api/${resource}/${id}`, { method: "DELETE" });
    toast("Deleted.", "success");
    router();
  } catch {}
}

// ============================================================================
// DASHBOARD
// ============================================================================
let charts = {};
function destroyChart(id) { if (charts[id]) { charts[id].destroy(); delete charts[id]; } }

function money(n) {
  return "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

// Shared chart colours matching the maroon palette
const CHART_COLORS = {
  primary:   "#6B0A23",   // deep maroon
  secondary: "#DA9FA6",   // dusty rose
  tertiary:  "#F9D0D5",   // soft rose
  quaternary:"#8C5966",   // muted maroon
  quinary:   "#A3838C",   // ink muted
  palette: ["#6B0A23", "#DA9FA6", "#F9D0D5", "#8C5966", "#A3838C", "#4A0617"],
};

async function loadDashboard() {
  const dateEl = document.getElementById("dashboard-date");
  if (dateEl) {
    dateEl.textContent = new Date().toLocaleDateString("en-IN", {
      weekday: "long", year: "numeric", month: "long", day: "numeric",
    });
  }

  const kpis = await api("/api/dashboard/kpis");

  // -------- 5 ID-based KPI cards (Total Revenue, Total Orders, Next Delivery, Urgent Delivery, Net Profit) --------
  const revenueEl = document.getElementById("kpi-revenue");
  if (revenueEl) revenueEl.textContent = money(kpis.total_revenue ?? 0);

  const ordersEl = document.getElementById("kpi-orders");
  if (ordersEl) ordersEl.textContent = kpis.total_orders ?? 0;

  const profitEl = document.getElementById("kpi-profit");
  if (profitEl) profitEl.textContent = money(kpis.total_profit ?? 0);

  // Compute next delivery + urgent counts
  try {
    const allOrders = await api("/api/orders");
    const today = new Date();
    const todayStr = today.toISOString().slice(0, 10);
    const threeDaysStr = new Date(today.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const upcoming = (allOrders || [])
      .filter((o) => o.delivery_date && o.delivery_date >= todayStr)
      .filter((o) => (o.order_status || "").toLowerCase() !== "cancelled")
      .filter((o) => (o.order_status || "").toLowerCase() !== "delivered");

    upcoming.sort((a, b) => a.delivery_date.localeCompare(b.delivery_date));

    const nextEl = document.getElementById("kpi-delivery-date");
    if (nextEl) {
      if (upcoming.length) {
        const d = new Date(upcoming[0].delivery_date);
        nextEl.textContent = d.toLocaleDateString("en-IN", {
          month: "short", day: "2-digit", year: "numeric",
        });
      } else {
        nextEl.textContent = "—";
      }
    }

    const urgent = upcoming.filter((o) => o.delivery_date <= threeDaysStr);
    const urgentEl = document.getElementById("kpi-urgent-delivery");
    if (urgentEl) urgentEl.textContent = `${urgent.length} Order${urgent.length === 1 ? "" : "s"}`;
  } catch (err) {
    console.error("Dashboard delivery KPIs failed:", err);
  }

  // -------- Sales overview (line chart) --------
  const trend = await api("/api/dashboard/sales-overview?days=30");
  destroyChart("salesOverview");
  const salesCanvas = document.getElementById("chart-sales-overview");
  if (salesCanvas) {
    charts.salesOverview = new Chart(salesCanvas, {
      type: "line",
      data: {
        labels: trend.map((d) => {
          const dt = new Date(d.date);
          return dt.toLocaleDateString("en-IN", { month: "short", day: "2-digit" });
        }),
        datasets: [{
          label: "Revenue",
          data: trend.map((d) => d.revenue),
          borderColor: CHART_COLORS.primary,
          backgroundColor: "rgba(107,10,35,0.10)",
          fill: true,
          tension: 0.35,
          pointBackgroundColor: CHART_COLORS.primary,
          pointBorderColor: CHART_COLORS.primary,
          pointRadius: 3,
        }],
      },
      options: {
        plugins: { legend: { display: false } },
        scales: {
          y: { beginAtZero: true, ticks: { color: CHART_COLORS.primary }, grid: { color: "rgba(107,10,35,0.06)" } },
          x: { ticks: { color: CHART_COLORS.primary }, grid: { display: false } },
        },
      },
    });
  }

  // -------- Top products (bar chart) --------
  const topProducts = await api("/api/dashboard/top-products?limit=6");
  destroyChart("topProducts");
  const topCanvas = document.getElementById("chart-top-products");
  if (topCanvas) {
    charts.topProducts = new Chart(topCanvas, {
      type: "bar",
      data: {
        labels: topProducts.map((p) => p.product_name),
        datasets: [{
          label: "Revenue",
          data: topProducts.map((p) => p.units_sold ?? p.revenue),
          backgroundColor: CHART_COLORS.primary,
          borderRadius: 6,
        }],
      },
      options: {
        plugins: { legend: { display: false } },
        scales: {
          y: { beginAtZero: true, ticks: { color: CHART_COLORS.primary }, grid: { color: "rgba(107,10,35,0.06)" } },
          x: { ticks: { color: CHART_COLORS.primary, font: { size: 10 } }, grid: { display: false } },
        },
      },
    });
  }

  // -------- Profit per category (doughnut) --------
  const profitCat = await api("/api/dashboard/profit-by-category");
  destroyChart("profitCategory");
  const profitCanvas = document.getElementById("chart-profit-category");
  if (profitCanvas) {
    charts.profitCategory = new Chart(profitCanvas, {
      type: "doughnut",
      data: {
        labels: profitCat.map((c) => c.category),
        datasets: [{
          data: profitCat.map((c) => c.profit),
          backgroundColor: CHART_COLORS.palette.slice(0, Math.max(1, profitCat.length)),
          borderColor: "#FFFFFF",
          borderWidth: 2,
        }],
      },
      options: {
        cutout: "55%",
        plugins: {
          legend: {
            position: "bottom",
            labels: { color: CHART_COLORS.primary, font: { family: "Manrope", size: 11 }, boxWidth: 14 },
          },
        },
      },
    });
  }
}

function kpiCard(label, value, accentClass = "") {
  return `<div class="kpi-card ${accentClass}"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div></div>`;
}

// ============================================================================
// TABLES
// ============================================================================
async function loadTable(resource) {
  const rows = await api(`/api/${resource}`);
  const tbody = document.querySelector(`#table-${resource} tbody`);
  const empty = document.getElementById(`empty-${resource}`);
  if (!tbody) return;
  tbody.innerHTML = "";
  if (empty) empty.classList.toggle("hidden", rows.length > 0);

  rows.forEach((r) => {
    const tr = document.createElement("tr");
    if (resource === "products") {
      tr.innerHTML = `
        <td>${shortId(r.product_id)}</td><td>${esc(r.product_name)}</td><td>${esc(r.category) || "—"}</td>
        <td>${money(r.selling_price)}</td><td>${r.profit_margin ?? "—"}%</td>
        <td>${statusBadge(r.status)}</td>${actionsCell("products", r.product_id)}`;
    } else if (resource === "inventory") {
      tr.innerHTML = `
        <td>${shortId(r.inventory_id)}</td><td>${esc(r.item_name)}</td><td>${esc(r.category) || "—"}</td>
        <td>${esc(r.unit)}</td><td>${r.quantity_available}</td>
        <td>${statusBadge(r.status)}</td>${actionsCell("inventory", r.inventory_id)}`;
    } else if (resource === "expenses") {
      tr.innerHTML = `
        <td>${shortId(r.expense_id)}</td><td>${esc(r.expense_name)}</td><td>${esc(r.category) || "—"}</td>
        <td>${money(r.amount)}</td><td>${esc(fmtDate(r.expense_date))}</td><td>${esc(r.payment_mode)}</td>
        <td>${statusBadge(r.payment_status)}</td>${actionsCell("expenses", r.expense_id)}`;
    }
    tbody.appendChild(tr);
    wireRowActions(tr, resource, r);
  });

  wireSearch(resource);
}

async function loadCustomersTable() {
  const [customers, orders] = await Promise.all([api("/api/customers"), api("/api/orders")]);
  const byCustomer = {};
  orders.forEach((o) => {
    if (!o.customer_id) return;
    byCustomer[o.customer_id] = byCustomer[o.customer_id] || { count: 0, spent: 0, last: null };
    byCustomer[o.customer_id].count += 1;
    byCustomer[o.customer_id].spent += Number(o.total_amount);
    if (!byCustomer[o.customer_id].last || o.order_date > byCustomer[o.customer_id].last) {
      byCustomer[o.customer_id].last = o.order_date;
    }
  });

  const tbody = document.querySelector("#table-customers tbody");
  const empty = document.getElementById("empty-customers");
  if (!tbody) return;
  tbody.innerHTML = "";
  if (empty) empty.classList.toggle("hidden", customers.length > 0);

  customers.forEach((c) => {
    const agg = byCustomer[c.customer_id] || { count: 0, spent: 0, last: null };
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${shortId(c.customer_id)}</td><td>${esc(c.customer_name)}</td><td>${esc(c.phone) || "—"}</td>
      <td>${esc(c.email) || "—"}</td><td>${esc(c.city) || "—"}</td><td>${agg.count}</td>
      <td>${money(agg.spent)}</td><td>${esc(agg.last) || "—"}</td>
      <td>${statusBadge(c.customer_type)}</td>${actionsCell("customers", c.customer_id)}`;
    tbody.appendChild(tr);
    wireRowActions(tr, "customers", c);
  });
  wireSearch("customers");
}

async function loadOrdersTable() {
  const orders = await api("/api/orders");
  const tbody = document.querySelector("#table-orders tbody");
  const empty = document.getElementById("empty-orders");
  if (!tbody) return;
  tbody.innerHTML = "";
  if (empty) empty.classList.toggle("hidden", orders.length > 0);

  orders.forEach((o) => {
    const custName = esc(o.customers?.customer_name || o.customer_id || "—");

    const items = o.items || [];
    let itemsText = "—";
    let itemsTooltip = "";
    if (items.length === 1) {
      const it = items[0];
      const qty = it.quantity && Number(it.quantity) !== 1 ? `${it.quantity}× ` : "";
      itemsText = `${qty}${it.product_name}`;
    } else if (items.length > 1) {
      const first = items[0];
      const rest = items.length - 1;
      itemsText = `${first.product_name} + ${rest} more`;
    }
    if (items.length) {
      itemsTooltip = items
        .map((it) => {
          const unit = money(it.unit_price);
          const sub = money(it.subtotal ?? (it.quantity * it.unit_price));
          return `${it.quantity} × ${it.product_name} @ ${unit} = ${sub}`;
        })
        .join("\n");
    }

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${shortId(o.order_id)}</td>
      <td>${custName}</td>
      <td title="${escAttr(itemsTooltip)}">${esc(itemsText)}</td>
      <td>${esc(fmtDate(o.order_date))}</td>
      <td>${money(o.total_amount)}</td>
      <td>${statusBadge(o.payment_status)}</td>
      <td>${statusBadge(o.order_status)}</td>
      <td>${esc(fmtDate(o.delivery_date))}</td>
      <td>${esc(o.special_instructions) || "—"}</td>
      ${actionsCell("orders", o.order_id)}`;
    tbody.appendChild(tr);
    wireRowActions(tr, "orders", o);
  });
  wireSearch("orders");
}

function shortId(id) { return id ? String(id).slice(0, 8) : "—"; }
function statusBadge(status) {
  if (!status) return "—";
  const cls = "status-" + String(status).toLowerCase().replace(/\s+/g, "");
  return `<span class="status-badge ${escAttr(cls)}">${esc(status)}</span>`;
}
function actionsCell(resource, id) {
  return `<td class="row-actions">
    <button class="icon-btn" data-edit="${id}">Edit</button>
    <button class="icon-btn danger" data-delete="${id}">Delete</button>
  </td>`;
}
function wireRowActions(tr, resource, record) {
  const editBtn = tr.querySelector("[data-edit]");
  const delBtn = tr.querySelector("[data-delete]");
  const id = editBtn?.dataset.edit;
  tr.dataset.search = JSON.stringify(record).toLowerCase();

  editBtn?.addEventListener("click", () => {
    if (state.demoMode) { toast("Demo mode is read-only. Sign up to edit your own data.", "error"); return; }
    openRecordModal(resource, { id, data: record });
  });
  delBtn?.addEventListener("click", () => deleteRecord(resource, id));
}
function wireSearch(resource) {
  const input = document.querySelector(`[data-search-for="${resource}"]`);
  if (!input) return;
  input.oninput = () => {
    const q = input.value.toLowerCase();
    document.querySelectorAll(`#table-${resource} tbody tr`).forEach((tr) => {
      tr.classList.toggle("hidden", !!q && !(tr.dataset.search || "").includes(q));
    });
  };
}

// ============================================================================
// ANALYTICS — 6 charts + 2 lists, maroon palette
// ============================================================================
async function loadAnalytics() {
  const summary = await api("/api/analytics/summary");
  window.__lastAnalytics = summary;

  const kpiEl = document.getElementById("kpi-grid-analytics");
  if (kpiEl) {
    kpiEl.innerHTML = `
      ${kpiCard("Total revenue", money(summary.kpis.total_revenue))}
      ${kpiCard("Total profit", money(summary.kpis.total_profit), "accent-blush")}
      ${kpiCard("Total orders", summary.kpis.total_orders, "accent-plum")}
      ${kpiCard("Total customers", summary.kpis.total_customers, "accent-success")}
    `;
  }

  // -------- Revenue trend (line) --------
  destroyChart("revenueTrend");
  const revCanvas = document.getElementById("chart-revenue-trend");
  if (revCanvas) {
    charts.revenueTrend = new Chart(revCanvas, {
      type: "line",
      data: {
        labels: summary.revenue_trend.map((d) => {
          const dt = new Date(d.date);
          return dt.toLocaleDateString("en-IN", { month: "short" });
        }),
        datasets: [{
          label: "Revenue",
          data: summary.revenue_trend.map((d) => d.revenue),
          borderColor: CHART_COLORS.primary,
          backgroundColor: "rgba(107,10,35,0.10)",
          fill: true,
          tension: 0.35,
          pointBackgroundColor: CHART_COLORS.primary,
          pointBorderColor: CHART_COLORS.primary,
          pointRadius: 3,
        }],
      },
      options: {
        plugins: { legend: { display: false } },
        scales: {
          y: { beginAtZero: true, ticks: { color: CHART_COLORS.primary }, grid: { color: "rgba(107,10,35,0.06)" } },
          x: { ticks: { color: CHART_COLORS.primary }, grid: { display: false } },
        },
      },
    });
  }

  // -------- Customers Repeat Rate (doughnut) --------
  destroyChart("customerRepeat");
  const repeatCanvas = document.getElementById("chart-customer-repeat");
  if (repeatCanvas) {
    let customersList = [];
    try {
      customersList = await api("/api/customers");
    } catch { customersList = []; }

    const returning = customersList.filter(
      (c) => c.customer_type === "Returning" || c.customer_type === "Loyal"
    ).length;
    const brandNew = Math.max(0, customersList.length - returning);

    charts.customerRepeat = new Chart(repeatCanvas, {
      type: "doughnut",
      data: {
        labels: ["Repeat Clients", "First-Time Clients"],
        datasets: [{
          data: [returning, brandNew],
          backgroundColor: [CHART_COLORS.primary, CHART_COLORS.secondary],
          borderColor: "#FFFFFF",
          borderWidth: 2,
        }],
      },
      options: {
        cutout: "55%",
        plugins: {
          legend: {
            position: "bottom",
            labels: { color: CHART_COLORS.primary, font: { family: "Manrope", size: 11 }, boxWidth: 14 },
          },
        },
      },
    });
  }

  // -------- Payment Methods Breakdown (bar) --------
  destroyChart("paymentMethods");
  const payCanvas = document.getElementById("chart-payment-methods");
  if (payCanvas) {
    let ordersList = [];
    try {
      ordersList = await api("/api/orders");
    } catch { ordersList = []; }

    const modes = {};
    (ordersList || []).forEach((o) => {
      const m = o.payment_status || "Pending";
      modes[m] = (modes[m] || 0) + 1;
    });

    const labels = Object.keys(modes);
    const values = Object.values(modes);

    charts.paymentMethods = new Chart(payCanvas, {
      type: "bar",
      data: {
        labels: labels.length ? labels : ["No data"],
        datasets: [{
          data: values.length ? values : [0],
          backgroundColor: CHART_COLORS.primary,
          borderRadius: 4,
        }],
      },
      options: {
        plugins: { legend: { display: false } },
        scales: {
          y: { beginAtZero: true, ticks: { color: CHART_COLORS.primary }, grid: { color: "rgba(107,10,35,0.06)" } },
          x: { ticks: { color: CHART_COLORS.primary }, grid: { display: false } },
        },
      },
    });
  }

  // -------- Sales by category (pie) --------
  destroyChart("salesCategory");
  const salesCatCanvas = document.getElementById("chart-sales-category");
  if (salesCatCanvas) {
    charts.salesCategory = new Chart(salesCatCanvas, {
      type: "pie",
      data: {
        labels: summary.sales_by_category.map((c) => c.category),
        datasets: [{
          data: summary.sales_by_category.map((c) => c.profit),
          backgroundColor: CHART_COLORS.palette.slice(0, Math.max(1, summary.sales_by_category.length)),
          borderColor: "#FFFFFF",
          borderWidth: 2,
        }],
      },
      options: {
        plugins: {
          legend: {
            position: "bottom",
            labels: { color: CHART_COLORS.primary, font: { family: "Manrope", size: 11 }, boxWidth: 14 },
          },
        },
      },
    });
  }

  // -------- Expenditure breakdown (doughnut) --------
  destroyChart("expenditure");
  const expCanvas = document.getElementById("chart-expenditure");
  if (expCanvas) {
    charts.expenditure = new Chart(expCanvas, {
      type: "doughnut",
      data: {
        labels: summary.expense_breakdown.map((e) => e.category),
        datasets: [{
          data: summary.expense_breakdown.map((e) => e.amount),
          backgroundColor: CHART_COLORS.palette.slice(0, Math.max(1, summary.expense_breakdown.length)),
          borderColor: "#FFFFFF",
          borderWidth: 2,
        }],
      },
      options: {
        cutout: "55%",
        plugins: {
          legend: {
            position: "bottom",
            labels: { color: CHART_COLORS.primary, font: { family: "Manrope", size: 11 }, boxWidth: 14 },
          },
        },
      },
    });
  }

  // -------- Gross vs net profit (bar, two bars per quarter) --------
  destroyChart("profitCompare");
  const profitCompCanvas = document.getElementById("chart-profit-compare");
  if (profitCompCanvas) {
    // Split revenue trend into 4 roughly-equal buckets (quarters)
    const trend = summary.revenue_trend || [];
    const bucketSize = Math.max(1, Math.ceil(trend.length / 4));
    const grossBuckets = [0, 0, 0, 0];
    trend.forEach((d, i) => {
      const bucket = Math.min(3, Math.floor(i / bucketSize));
      grossBuckets[bucket] += Number(d.revenue || 0);
    });

    // Approximate net per bucket using the overall net/gross ratio
    const grossTotal = grossBuckets.reduce((a, b) => a + b, 0) || 1;
    const netTotal = Number(summary.net_profit || 0);
    const netRatio = netTotal / grossTotal;
    const netBuckets = grossBuckets.map((g) => Math.round(g * netRatio));

    charts.profitCompare = new Chart(profitCompCanvas, {
      type: "bar",
      data: {
        labels: ["Q1", "Q2", "Q3", "Q4"],
        datasets: [
          { label: "Gross Revenue", data: grossBuckets, backgroundColor: CHART_COLORS.primary, borderRadius: 4 },
          { label: "Net Profit", data: netBuckets, backgroundColor: CHART_COLORS.secondary, borderRadius: 4 },
        ],
      },
      options: {
        plugins: {
          legend: {
            position: "top",
            labels: { color: CHART_COLORS.primary, font: { family: "Manrope", size: 12 }, boxWidth: 14 },
          },
        },
        scales: {
          y: { beginAtZero: true, ticks: { color: CHART_COLORS.primary }, grid: { color: "rgba(107,10,35,0.06)" } },
          x: { ticks: { color: CHART_COLORS.primary }, grid: { display: false } },
        },
      },
    });
  }

  // -------- Lists --------
  const topProdsEl = document.getElementById("list-top-products");
  if (topProdsEl) {
    topProdsEl.innerHTML =
      (summary.top_products || []).slice(0, 5).map((p) => `<li>${esc(p.product_name)} — ${money(p.revenue)}</li>`).join("") || "<li>No sales yet</li>";
  }

  const topCustsEl = document.getElementById("list-top-customers");
  if (topCustsEl) {
    topCustsEl.innerHTML =
      (summary.top_customers || []).slice(0, 5).map((c) => `<li>${esc(c.customer_name)} — ${money(c.total_spent)}</li>`).join("") || "<li>No customers yet</li>";
  }
}

// ============================================================================
// PDF REPORT — designed version
// ============================================================================
const reportBtn = document.getElementById("btn-download-report");
if (reportBtn) reportBtn.addEventListener("click", () => {
  const s = window.__lastAnalytics;
  if (!s) { toast("Load Analytics first.", "error"); return; }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const M = 40;
  const ACCENT = [232, 184, 109];
  const PLUM = [44, 27, 66];
  const INK = [40, 30, 55];
  const SOFT = [130, 120, 145];
  const GOOD = [78, 154, 107];
  const WARN = [217, 140, 61];
  const BAD = [200, 83, 95];
  const LINE = [230, 225, 235];

  const bizName = (state.business && state.business.business_name) || "Your Business";

  const fmtMoney = (n) => "Rs " + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 });
  const money = (n) => "Rs " + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 });

  doc.setFillColor(...PLUM);
  doc.rect(0, 0, W, 110, "F");

  doc.setTextColor(...ACCENT);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text("FEMIFY", M, 40);

  doc.setTextColor(255, 255, 255);
  doc.setFontSize(22);
  doc.text(bizName, M, 70);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(220, 210, 230);
  doc.text("Business Report  ·  " + new Date().toLocaleDateString("en-IN", {
    day: "numeric", month: "long", year: "numeric"
  }), M, 92);

  let y = 140;

  const cardW = (W - M * 2 - 3 * 12) / 4;
  const cardH = 68;
  const kpis = [
    { label: "TOTAL REVENUE", value: fmtMoney(s.kpis.total_revenue), color: INK },
    { label: "GROSS PROFIT",  value: fmtMoney(s.gross_profit),       color: INK },
    { label: "NET PROFIT",    value: fmtMoney(s.net_profit),
      color: s.net_profit >= 0 ? GOOD : BAD },
    { label: "ORDERS",        value: String(s.kpis.total_orders || 0), color: INK },
  ];
  kpis.forEach((k, i) => {
    const x = M + i * (cardW + 12);
    doc.setFillColor(250, 247, 240);
    doc.roundedRect(x, y, cardW, cardH, 6, 6, "F");
    doc.setFillColor(...k.color);
    doc.rect(x, y, 4, cardH, "F");
    doc.setTextColor(...SOFT);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.text(k.label, x + 12, y + 22);
    doc.setTextColor(...k.color);
    doc.setFontSize(16);
    doc.text(k.value, x + 12, y + 48);
  });
  y += cardH + 24;

  const gross = Number(s.gross_profit || 0);
  const net = Number(s.net_profit || 0);
  const revenue = Number(s.kpis.total_revenue || 0);
  const margin = revenue > 0 ? Math.round((gross / revenue) * 100) : 0;

  let banner = null;
  if (net < 0) {
    banner = {
      color: BAD,
      title: "Attention: net profit is negative",
      body:
        `Your expenses (${fmtMoney(s.total_expenses)}) exceeded your gross profit (${fmtMoney(gross)}). ` +
        `Review one-time purchases like equipment or bulk ingredients — or focus on increasing order volume.`,
    };
  } else if (margin < 15 && revenue > 0) {
    banner = {
      color: WARN,
      title: "Thin profit margin",
      body:
        `Gross margin is only ${margin}% of revenue. Consider reviewing supplier costs ` +
        `or raising prices on your lowest-margin products.`,
    };
  } else if (net > 0) {
    banner = {
      color: GOOD,
      title: "Healthy profit this period",
      body:
        `You earned ${fmtMoney(net)} net profit on ${fmtMoney(revenue)} revenue ` +
        `(${margin}% gross margin). Keep doing what you're doing.`,
    };
  }

  if (banner) {
    doc.setFillColor(252, 250, 245);
    doc.roundedRect(M, y, W - M * 2, 78, 6, 6, "F");
    doc.setFillColor(...banner.color);
    doc.rect(M, y, 5, 78, "F");

    doc.setTextColor(...banner.color);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.text(banner.title, M + 16, y + 24);

    doc.setTextColor(...INK);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    const bodyLines = doc.splitTextToSize(banner.body, W - M * 2 - 32);
    doc.text(bodyLines, M + 16, y + 44);

    y += 78 + 24;
  }

  const colW = (W - M * 2 - 20) / 2;
  const colLeftX = M;
  const colRightX = M + colW + 20;
  const sectionTop = y;

  const drawList = (title, rows, valueKey, x) => {
    doc.setTextColor(...PLUM);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.text(title, x, sectionTop);

    doc.setDrawColor(...LINE);
    doc.setLineWidth(0.7);
    doc.line(x, sectionTop + 8, x + colW, sectionTop + 8);

    const max = Math.max(1, ...rows.map((r) => Number(r[valueKey]) || 0));
    let ry = sectionTop + 30;
    rows.slice(0, 5).forEach((r, i) => {
      const label = r.product_name || r.customer_name || "—";
      const val = Number(r[valueKey]) || 0;
      const pct = val / max;

      doc.setTextColor(...INK);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      const truncLabel = label.length > 26 ? label.slice(0, 24) + "…" : label;
      doc.text(`${i + 1}. ${truncLabel}`, x, ry);

      doc.setFont("helvetica", "bold");
      doc.setTextColor(...PLUM);
      const valueText = fmtMoney(val);
      doc.text(valueText, x + colW, ry, { align: "right" });

      doc.setFillColor(240, 236, 246);
      doc.roundedRect(x, ry + 4, colW, 4, 2, 2, "F");
      doc.setFillColor(...ACCENT);
      doc.roundedRect(x, ry + 4, colW * pct, 4, 2, 2, "F");

      ry += 30;
    });

    return ry;
  };

  const leftEnd = drawList("Top products", s.top_products || [], "revenue", colLeftX);
  const rightEnd = drawList("Top customers", s.top_customers || [], "total_spent", colRightX);
  y = Math.max(leftEnd, rightEnd) + 10;

  let recs = [];
  try {
    recs = window.__lastRecommendations || [];
  } catch (e) { /* noop */ }

  if (recs.length) {
    doc.setTextColor(...PLUM);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.text("What to focus on next", M, y + 10);
    doc.setDrawColor(...LINE);
    doc.line(M, y + 20, W - M, y + 20);
    y += 36;

    recs.slice(0, 3).forEach((r) => {
      const bulletColor =
        r.severity === "warning" ? WARN :
        r.severity === "positive" ? GOOD : ACCENT;

      doc.setFillColor(...bulletColor);
      doc.circle(M + 4, y - 3, 3, "F");

      doc.setTextColor(...INK);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(10);
      doc.text(r.title || "", M + 16, y);

      doc.setFont("helvetica", "normal");
      doc.setTextColor(...SOFT);
      doc.setFontSize(9);
      const msg = doc.splitTextToSize(r.message || "", W - M * 2 - 20);
      doc.text(msg.slice(0, 3), M + 16, y + 14);

      y += 16 + msg.slice(0, 3).length * 11 + 10;
    });
  }

  doc.setDrawColor(...LINE);
  doc.line(M, H - 40, W - M, H - 40);
  doc.setTextColor(...SOFT);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.text(`Generated by Femify · ${new Date().toLocaleDateString("en-IN")}`, M, H - 24);
  doc.text(bizName, W - M, H - 24, { align: "right" });

  doc.save("femify-business-report.pdf");
  toast("Report downloaded.", "success");
});

// ============================================================================
// RECOMMENDATIONS
// ============================================================================
const REC_META = {
  warning:     { label: "Needs attention", icon: "⚠" },
  opportunity: { label: "Opportunity",      icon: "↗" },
  positive:    { label: "Going well",       icon: "✓" },
};

async function loadRecommendations() {
  const list = document.getElementById("recommendations-list");
  const empty = document.getElementById("empty-recommendations");
  if (!list) return;
  list.innerHTML = `<p class="dropzone-sub">Analyzing your business data…</p>`;

  let recs = [];
  try {
    recs = await api("/api/recommendations");
    window.__lastRecommendations = recs;
  } catch {
    list.innerHTML = "";
    if (empty) empty.classList.remove("hidden");
    return;
  }

  if (empty) empty.classList.toggle("hidden", recs.length > 0);
  list.innerHTML = recs.map((r) => {
    const meta = REC_META[r.severity] || REC_META.opportunity;
    return `
      <div class="rec-card rec-${escAttr(r.severity)}">
        <div class="rec-tag">${meta.icon} ${meta.label}</div>
        <h3>${esc(r.title)}</h3>
        <p>${esc(r.message)}</p>
      </div>`;
  }).join("");
}

const recRefreshBtn = document.getElementById("btn-refresh-recommendations");
if (recRefreshBtn) recRefreshBtn.addEventListener("click", loadRecommendations);

// ============================================================================
// AI ASSISTANT
// ============================================================================
const chatForm = document.getElementById("chat-form");
if (chatForm) chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("chat-input");
  if (!input) return;
  const message = input.value.trim();
  if (!message) return;
  appendChat("user", message);
  input.value = "";
  state.chatHistory.push({ role: "user", content: message });

  const typingEl = appendChat("assistant", "Thinking…");
  try {
    const res = await api("/api/assistant/chat", {
      method: "POST",
      body: { message, history: state.chatHistory.slice(0, -1) },
    });
    typingEl.textContent = res.reply;
    state.chatHistory.push({ role: "assistant", content: res.reply });
  } catch {
    typingEl.textContent = "I couldn't reach the assistant service just now — please try again.";
  }
});

function formatChatText(raw) {
  // 1. Escape HTML first
  let s = esc(raw);

  // 2. Bold: match **...** cleanly (even across spaces/punctuation)
  s = s.replace(/\*\*([\s\S]+?)\*\*/g, "<strong>$1</strong>");

  // 3. Italic: *text* → <em>text</em> (avoiding ** and HTML tags)
  s = s.replace(/(^|[^*])\*([^*\n<>]+?)\*(?!\*)/g, "$1<em>$2</em>");

  // 4. Clean up any stray leftover asterisks
  s = s.replace(/\*\*/g, "");

  // 5. Convert inline or line bullets (" - " or "• ") into list items
  s = s.replace(/(?:^|\s)(?:- |• )([^\n]+)/g, "\n<li>$1</li>");

  // 6. Wrap consecutive <li> items in a <ul>
  s = s.replace(/(?:<li>[\s\S]*?<\/li>\s*)+/g, (match) => `<ul>${match.trim()}</ul>`);

  // 7. Paragraph breaks & single line breaks (without wrapping <ul> in <p>)
  s = s
    .split(/\n{2,}/)
    .map((block) => {
      const trimmed = block.trim();
      if (!trimmed) return "";
      if (trimmed.startsWith("<ul>")) return trimmed;
      return `<p>${trimmed.replace(/\n+/g, "<br>")}</p>`;
    })
    .join("");

  return s;
}

function appendChat(role, text) {
  const log = document.getElementById("chat-log");
  if (!log) return;
  const el = document.createElement("div");
  el.className = `chat-msg chat-${role}`;
  // Only assistant messages get markdown-rendered. User messages stay plain text.
  if (role === "assistant") {
    el.innerHTML = formatChatText(text);
  } else {
    el.textContent = text;
  }
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

// ============================================================================
// PROFILE
// ============================================================================
async function loadProfile() {
  if (state.demoMode) {
    const form = document.getElementById("form-profile");
    if (form) form.querySelectorAll("input, textarea").forEach((i) => (i.disabled = true));
    return;
  }
  const business = await api("/api/business/profile");
  const form = document.getElementById("form-profile");
  if (!form) return;
  Object.entries(business).forEach(([key, val]) => {
    const field = form.elements.namedItem(key);
    if (field) field.value = val ?? "";
  });

  // Update avatar initials from owner_name
  const circle = document.querySelector(".profile-avatar-circle");
  const name = (business.owner_name || business.business_name || "").trim();
  if (circle && name) {
    circle.textContent = name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  }
}

const formProfile = document.getElementById("form-profile");
if (formProfile) formProfile.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.demoMode) { toast("Demo mode is read-only.", "error"); return; }
  const fd = new FormData(e.target);
  try {
    await api("/api/business/profile", { method: "PUT", body: Object.fromEntries(fd.entries()) });
    toast("Profile updated.", "success");
  } catch {}
});

// ============================================================================
// VOICE ORDER — shared helpers for live (as-you-speak) parsing
// ============================================================================
// Calls the parser without the global api() helper so live updates fail
// quietly (no toast every time a half-finished sentence can't be parsed).
async function voiceParseRequest(transcript, { demo = false, signal } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (!demo && state.authToken) headers["Authorization"] = `Bearer ${state.authToken}`;
  const url = `${CONFIG.API_BASE_URL}/api/orders/voice-parse${demo ? "?demo=true" : ""}`;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ transcript }), signal });
  let json;
  try { json = await res.json(); } catch { json = { success: false, error: "Unexpected server response" }; }
  if (!res.ok || json.success === false) throw new Error(json.error || `Request failed (${res.status})`);
  return json.data;
}

// Debounced parser: call schedule(text) on every new phrase; only the latest
// request is allowed to update the screen, older ones are cancelled.
function createLiveParser({ demo, delay = 700, onStart, onResult, onError, onIdle }) {
  let timer = null, controller = null, lastSent = "", seq = 0;

  async function run(text, force = false) {
    text = (text || "").trim();
    if (!text || (!force && text === lastSent)) return;
    lastSent = text;
    if (controller) controller.abort();
    controller = new AbortController();
    const mySeq = ++seq;
    onStart?.();
    try {
      const data = await voiceParseRequest(text, {
        demo: typeof demo === "function" ? demo() : demo,
        signal: controller.signal,
      });
      if (mySeq === seq) onResult?.(data.order, text);
    } catch (err) {
      if (err.name === "AbortError") return;
      if (mySeq === seq) onError?.(err.message || "Couldn't read that order");
    } finally {
      if (mySeq === seq) onIdle?.();
    }
  }

  return {
    schedule(text) { clearTimeout(timer); timer = setTimeout(() => run(text), delay); },
    flush(text, force = false) { clearTimeout(timer); return run(text, force); },
    reset() { clearTimeout(timer); if (controller) controller.abort(); lastSent = ""; seq++; },
  };
}

// ============================================================================
// VOICE ORDER — speak an order, review it, save it
// ============================================================================
(function setupVoiceOrder() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  let listening = false;
  let finalText = "";
  let reviewTouched = false;
  let manualParse = false;     // true while "Understand order" is running, so the live parser stays out of the way   // once the owner edits the review form, live updates stop overwriting it

  const overlay = document.createElement("div");
  overlay.id = "voice-backdrop";
  overlay.className = "voice-backdrop hidden";
  overlay.innerHTML = `
    <div class="voice-modal">
      <div class="modal-head">
        <h3>Speak your order</h3>
        <button type="button" class="modal-close" id="voice-close">&times;</button>
      </div>
      <p class="setup-hint">Tap the mic and say the customer, items, quantity, price and delivery date. The order fills in below as you speak. You can also type.</p>
      <div class="voice-controls">
        <button type="button" class="voice-mic" id="voice-mic" aria-label="Start or stop listening">🎤</button>
        <label class="voice-lang">Language
          <select id="voice-lang">
            <option value="en-IN">English (India)</option>
            <option value="hi-IN">Hindi</option>
            <option value="gu-IN">Gujarati</option>
          </select>
        </label>
      </div>
      <p class="dropzone-sub" id="voice-status"></p>
      <textarea id="voice-text" rows="4" placeholder="e.g. Aarohi Mehta, 2 chocolate truffle cakes at 750 each, delivery tomorrow, paid"></textarea>
      <button type="button" class="btn btn-primary btn-block" id="voice-parse" style="margin-top:.9rem">Understand order</button>
      <div id="voice-review" class="voice-review hidden"></div>
    </div>`;
  document.body.appendChild(overlay);

  const $ = (id) => document.getElementById(id);
  const micBtn = $("voice-mic"), statusEl = $("voice-status"), textEl = $("voice-text"),
        reviewEl = $("voice-review");

  reviewEl.addEventListener("input", () => { reviewTouched = true; });

  // Live preview: the review form fills in while the owner is still talking.
  const live = createLiveParser({
    demo: () => state.demoMode,
    onStart: () => { if (listening) statusEl.textContent = "Listening… updating your order."; },
    onResult: (order) => {
      if (overlay.classList.contains("hidden") || reviewTouched) return;
      renderReview(order, { scroll: false });
    },
    onIdle: () => { if (listening) statusEl.textContent = "Listening… keep going, the order updates as you speak."; },
  });

  // ---- Button on the Orders page ----
  const actions = document.querySelector("#view-orders .view-actions");
  if (actions) {
    const btn = document.createElement("button");
    btn.className = "btn btn-ghost";
    btn.type = "button";
    btn.textContent = "🎤 Speak order";
    btn.addEventListener("click", openVoice);
    actions.insertBefore(btn, actions.firstChild);
  }

  function openVoice() {
    live.reset();
    reviewTouched = false;
    finalText = "";
    textEl.value = "";
    reviewEl.classList.add("hidden");
    reviewEl.innerHTML = "";
    statusEl.textContent = SR ? "Tap the mic to start." : "Voice isn't supported in this browser — type your order instead (Chrome or Edge work best).";
    overlay.classList.remove("hidden");
  }
  function closeVoice() {
    stopListening();
    live.reset();
    overlay.classList.add("hidden");
  }
  $("voice-close").addEventListener("click", closeVoice);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) closeVoice(); });

  // ---- Speech recognition ----
  function startListening() {
    if (!SR) { toast("Speech recognition isn't supported here. Please type your order.", "error"); return; }
    recognition = new SR();
    recognition.lang = $("voice-lang").value;
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (e) => {
      let interim = "", gotFinal = false;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) { finalText += t + " "; gotFinal = true; }
        else interim += t;
      }
      textEl.value = finalText + interim;
      if (gotFinal) live.schedule(finalText);
    };
    recognition.onerror = (e) => {
      const msg = e.error === "not-allowed" ? "Microphone is blocked. Allow mic access in your browser."
        : e.error === "no-speech" ? "Didn't hear anything. Try again."
        : "Mic error: " + e.error;
      statusEl.textContent = msg;
    };
    recognition.onend = () => {
      listening = false;
      micBtn.classList.remove("listening");
      if (!/blocked|Mic error|Didn't hear/.test(statusEl.textContent)) statusEl.textContent = "Stopped. Check the order below, or tap the mic to add more.";
      if (!reviewTouched && !manualParse && !overlay.classList.contains("hidden")) live.flush(textEl.value);
    };

    finalText = textEl.value ? textEl.value.trim() + " " : "";
    try {
      recognition.start();
      listening = true;
      micBtn.classList.add("listening");
      statusEl.textContent = "Listening… speak your order.";
    } catch (err) { console.error(err); }
  }
  function stopListening() {
    if (recognition && listening) recognition.stop();
    listening = false;
    micBtn.classList.remove("listening");
  }
  micBtn.addEventListener("click", () => (listening ? stopListening() : startListening()));
  textEl.addEventListener("input", () => { finalText = textEl.value + " "; });

  // ---- Parse with AI ----
  $("voice-parse").addEventListener("click", async () => {
    manualParse = true;
    stopListening();
    const transcript = textEl.value.trim();
    if (!transcript) { manualParse = false; toast("Say or type your order first.", "error"); return; }
    live.reset();
    reviewTouched = false;
    const btn = $("voice-parse");
    btn.disabled = true;
    btn.textContent = "Understanding…";
    try {
      const res = await api("/api/orders/voice-parse", { method: "POST", body: { transcript } });
      renderReview(res.order);
    } catch {} finally {
      manualParse = false;
      btn.disabled = false;
      btn.textContent = "Understand order";
    }
  });

  // ---- Review + edit ----
  function itemRow(it = {}) {
    return `<div class="voice-item">
      <input class="vi-name" placeholder="Product" value="${escAttr(it.product_name || "")}" />
      <input class="vi-qty" type="number" min="1" step="1" value="${escAttr(it.quantity ?? 1)}" />
      <input class="vi-price" type="number" min="0" step="0.01" placeholder="Price" value="${escAttr(it.unit_price ?? 0)}" />
      <button type="button" class="icon-btn danger vi-remove">✕</button>
    </div>`;
  }

  function renderReview(o, { scroll = true } = {}) {
    const pay = ["Pending", "Paid", "Refunded", "Failed"];
    reviewEl.classList.remove("hidden");
    reviewEl.innerHTML = `
      <h4>Check your order</h4>
      ${listening ? `<p class="voice-live-hint">Filling in as you speak — edit anything once you're done.</p>` : ""}
      <div class="voice-grid">
        <label>Customer <input id="vr-customer" value="${escAttr(o.customer_name)}" /></label>
        <label>Phone <input id="vr-phone" value="${escAttr(o.phone)}" /></label>
        <label>Delivery date <input id="vr-delivery" type="date" value="${escAttr(o.delivery_date)}" /></label>
        <label>Payment <select id="vr-payment">${pay.map((p) => `<option ${p === o.payment_status ? "selected" : ""}>${p}</option>`).join("")}</select></label>
      </div>
      <label>Notes <input id="vr-notes" value="${escAttr(o.special_instructions)}" /></label>
      <div class="voice-items-head"><span>Item</span><span>Qty</span><span>Price (₹)</span><span></span></div>
      <div id="vr-items">${(o.items.length ? o.items : [{}]).map(itemRow).join("")}</div>
      <button type="button" class="btn btn-ghost" id="vr-add-item">+ Add item</button>
      <p class="voice-total" id="vr-total"></p>
      <button type="button" class="btn btn-primary btn-block" id="vr-save">Save order</button>`;

    $("vr-add-item").addEventListener("click", () => {
      $("vr-items").insertAdjacentHTML("beforeend", itemRow());
      updateTotal();
    });
    $("vr-items").addEventListener("input", updateTotal);
    $("vr-items").addEventListener("click", (e) => {
      if (e.target.closest(".vi-remove")) { e.target.closest(".voice-item").remove(); updateTotal(); }
    });
    $("vr-save").addEventListener("click", saveVoiceOrder);
    updateTotal();
    if (scroll) reviewEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function collectItems() {
    return Array.from(document.querySelectorAll("#vr-items .voice-item")).map((row) => ({
      product_name: row.querySelector(".vi-name").value.trim(),
      quantity: Number(row.querySelector(".vi-qty").value) || 1,
      unit_price: Number(row.querySelector(".vi-price").value) || 0,
    })).filter((i) => i.product_name);
  }
  function updateTotal() {
    const total = collectItems().reduce((s, i) => s + i.quantity * i.unit_price, 0);
    const el = $("vr-total");
    if (el) el.textContent = "Total: " + money(total);
  }

  async function saveVoiceOrder() {
    if (state.demoMode) {
      toast("This is a demo — sign up to save your own orders.", "info");
      return;
    }
    const payload = {
      customer_name: $("vr-customer").value.trim(),
      phone: $("vr-phone").value.trim(),
      delivery_date: $("vr-delivery").value || null,
      payment_status: $("vr-payment").value,
      special_instructions: $("vr-notes").value.trim(),
      items: collectItems(),
    };
    if (!payload.customer_name) { toast("Please add the customer name.", "error"); return; }
    if (!payload.items.length) { toast("Add at least one item.", "error"); return; }

    const btn = $("vr-save");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      await api("/api/orders/voice-create", { method: "POST", body: payload });
      toast("Order saved.", "success");
      closeVoice();
      router();
    } catch {
      btn.disabled = false;
      btn.textContent = "Save order";
    }
  }

  
})();

function fmtDate(val) {
  if (!val) return "—";
  const s = String(val).trim();
  // YYYY-MM-DD (from ISO / <input type="date">)
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  // DD-MM-YYYY or DD/MM/YYYY
  m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return s;
}

// ============================================================================
// INIT
// ============================================================================
(async function init() {
  await initClerk();
  router();
})();