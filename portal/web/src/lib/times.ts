// When a message was written, as the chat shows it. `at` is Unix seconds.

const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })

const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

// Whole days between `at` and today: 0 today, 1 yesterday.
export function daysAgo(at: number, now: Date) {
  return Math.round((midnight(now) - midnight(new Date(at * 1000))) / 86_400_000)
}

export const dayOf = (at: number) => midnight(new Date(at * 1000))

// The line between days: "Today", "Yesterday", else "Thu, Nov 12" (with the year when it isn't this one).
export function dayLabel(at: number, now = new Date()) {
  const ago = daysAgo(at, now)
  if (ago === 0) return "Today"
  if (ago === 1) return "Yesterday"
  const d = new Date(at * 1000)
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) })
}

export const timeOf = (at: number) => clock(new Date(at * 1000))

// On hover: "Today at 9:14 AM", "Yesterday at 11:52 PM", else "14/11/26 at 11:52 PM".
export function fullTime(at: number, now = new Date()) {
  const ago = daysAgo(at, now)
  const d = new Date(at * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  const day = ago === 0 ? "Today" : ago === 1 ? "Yesterday" : `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${pad(d.getFullYear() % 100)}`
  return `${day} at ${clock(d)}`
}

// Calendar days, shared by both session lists and the transcript's day labels.
export function age(at: number, now = new Date()) {
  const days = daysAgo(at, now)
  if (days < 1) return "today"
  if (days < 2) return "yesterday"
  if (days < 7) return "this week"
  if (days < 30) return "this month"
  return "older"
}

export type SnoozePreset = {
  id: "1h" | "later" | "tomorrow" | "next-week"
  label: string
  until: number
}

// Local-time presets for the snooze modal. Every preset is strictly in the future.
export function snoozePresets(now = new Date()): SnoozePreset[] {
  const in1h = new Date(now.getTime() + 3_600_000)
  in1h.setSeconds(0, 0)

  const laterToday = now.getHours() < 17
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0, 0, 0)
    : new Date(now.getTime() + 3 * 3_600_000)
  if (now.getHours() >= 17) laterToday.setSeconds(0, 0)

  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0)

  const day = now.getDay() // 0 = Sun, 1 = Mon, ...
  const daysUntilMon = day === 1 ? 7 : (8 - day) % 7
  const nextWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilMon, 9, 0, 0, 0)

  return [
    { id: "1h", label: "In 1 hour", until: Math.floor(in1h.getTime() / 1000) },
    { id: "later", label: now.getHours() < 17 ? "Later today" : "In 3 hours", until: Math.floor(laterToday.getTime() / 1000) },
    { id: "tomorrow", label: "Tomorrow morning", until: Math.floor(tomorrow.getTime() / 1000) },
    { id: "next-week", label: "Next week", until: Math.floor(nextWeek.getTime() / 1000) },
  ]
}

// Compact local wake-up time for snoozed rows and presets: "4:15 PM", "Thu, 9:00 AM", or "Dec 18, 9:00 AM".
export function formatSnoozeTime(until: number, now = new Date()) {
  const target = new Date(until * 1000)
  const ahead = Math.round((midnight(target) - midnight(now)) / 86_400_000)
  if (ahead <= 0) return clock(target)
  if (ahead < 7) {
    const weekday = target.toLocaleDateString([], { weekday: "short" })
    return `${weekday}, ${clock(target)}`
  }
  const date = target.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(target.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  })
  return `${date}, ${clock(target)}`
}
