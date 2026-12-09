import { m } from '../../paraglide-admin/messages.js'
// 后台文案在访问时读取当前语言，避免跨请求共享已翻译的字符串。
export const ADMIN_COPY = {
  get heading() {
    return m.admin_admin()
  },
  get signedInAs() {
    return m.admin_signed_in_as()
  },
  get backToApp() {
    return m.admin_back_to_app()
  },
  get signOut() {
    return m.admin_sign_out()
  },
  get signingOut() {
    return m.admin_signing_out()
  },
  get signOutFailed() {
    return m.admin_could_not_sign_out_please_try_again()
  },
  nav: {
    get label() {
      return m.admin_admin_sections()
    },
    get openMenu() {
      return m.admin_nav_open()
    },
    get closeMenu() {
      return m.admin_nav_close()
    },
    tabs: (section: string) => m.admin_nav_tabs({ section }),
    get overview() {
      return m.admin_nav_overview()
    },
    get users() {
      return m.admin_nav_users()
    },
    get usersTab() {
      return m.admin_users()
    },
    get workspaces() {
      return m.admin_nav_tab_workspaces()
    },
    get credits() {
      return m.admin_nav_tab_credits()
    },
    get waitlist() {
      return m.admin_waitlist()
    },
    get orders() {
      return m.admin_nav_orders()
    },
    get payments() {
      return m.admin_nav_tab_payments()
    },
    get purchases() {
      return m.admin_one_time_purchases()
    },
    get subscriptions() {
      return m.admin_subscriptions()
    },
    get refunds() {
      return m.admin_refund_reviews()
    },
    get models() {
      return m.admin_nav_models()
    },
    get modelsTab() {
      return m.admin_models()
    },
    get plans() {
      return m.admin_nav_tab_plans()
    },
    get feedback() {
      return m.admin_feedback_nav()
    },
    get settings() {
      return m.admin_nav_settings()
    },
    get audit() {
      return m.admin_nav_audit()
    },
    get developer() {
      return m.admin_nav_developer()
    },
    get webhooks() {
      return m.admin_webhook_events()
    },
    get metrics() {
      return m.admin_metrics()
    },
  },
  overview: {
    get heading() {
      return m.admin_overview()
    },
    metricsRange: (from: string, to: string) => m.admin_daily_summaries_utc({ from: from, to: to }),
    get metricsUnavailable() {
      return m.admin_metrics_are_unavailable_right_now_shortcuts_still_work()
    },
    get noSummaries() {
      return m.admin_no_daily_summaries_yet()
    },
    get registrations() {
      return m.admin_registrations()
    },
    get paidWorkspaces() {
      return m.admin_paid_workspaces()
    },
    get paidConversion() {
      return m.admin_paid_conversion()
    },
    get creditsConsumed() {
      return m.admin_credits_consumed()
    },
    get shortcuts() {
      return m.admin_shortcuts()
    },
  },
  get empty() {
    return m.admin_no_records_yet()
  },
  get adjustCredits() {
    return m.admin_adjust_credits()
  },
} as const
