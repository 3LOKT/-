import {
  Bot,
  Crown,
  KeyRound,
  LayoutDashboard,
  Layers,
  Mic,
  Sparkles,
} from 'lucide-react';
import type { DashboardSection, DashboardState } from '../types';

interface SidebarProps {
  activeSection: DashboardSection;
  onSelectSection: (section: DashboardSection) => void;
  state: DashboardState;
  onSelectGuild: (guildId: string) => void;
}

const NAV_GROUPS: Array<{
  title: string;
  items: Array<{ id: DashboardSection; label: string; icon: typeof LayoutDashboard }>;
}> = [
  {
    title: 'القيادة والمزامنة',
    items: [
      { id: 'overview', label: 'لوحة القيادة', icon: LayoutDashboard },
      { id: 'server-roles', label: 'رولات السيرفر والمنح', icon: Layers },
    ],
  },
  {
    title: 'نظام الرولات الخاصة',
    items: [
      { id: 'private-roles', label: 'إدارة الرولات الخاصة', icon: Crown },
      { id: 'voice-rooms', label: 'الرومات الصوتية', icon: Mic },
      { id: 'studio', label: 'استوديو بطاقة !رولي', icon: Sparkles },
    ],
  },
  {
    title: 'البوت والربط الدائم',
    items: [
      { id: 'bot-settings', label: 'بيانات البوت والربط', icon: KeyRound },
    ],
  },
];

export function Sidebar({
  activeSection,
  onSelectSection,
  state,
  onSelectGuild,
}: SidebarProps) {
  return (
    <aside className="flex w-full flex-col border-b border-white/[0.08] bg-[#0A0E17] lg:sticky lg:top-0 lg:h-screen lg:w-[270px] lg:shrink-0 lg:border-b-0 lg:border-l">
      {/* Brand Wordmark */}
      <div className="flex items-center justify-between border-b border-white/[0.08] px-6 py-5">
        <button
          type="button"
          onClick={() => onSelectSection('overview')}
          className="font-display text-lg font-bold tracking-wider text-[#F8FAFC] whitespace-nowrap"
        >
          QQ · XX · DD
        </button>
        <span className="text-[11px] font-medium text-[#64748B]">VIP ROLES</span>
      </div>

      {/* Guild Switcher */}
      <div className="border-b border-white/[0.06] px-4 py-4">
        <label className="mb-2 block px-1 text-[11px] font-medium text-[#64748B]">
          السيرفر النشط
        </label>
        {state.guilds.length > 0 ? (
          <select
            value={state.activeGuildId || ''}
            onChange={(e) => onSelectGuild(e.target.value)}
            className="w-full rounded-lg border border-white/[0.1] bg-[#06080D] px-3 py-2 text-xs font-medium text-[#E2E8F0] outline-none focus:border-[#4F8BFF]"
          >
            {state.guilds.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} {g.botPresent ? '' : '(أضف البوت)'}
              </option>
            ))}
          </select>
        ) : (
          <button
            type="button"
            onClick={() => onSelectSection('bot-settings')}
            className="w-full rounded-lg border border-dashed border-white/[0.12] bg-[#06080D] px-3 py-2 text-right text-xs text-[#94A3B8] transition-colors hover:border-[#4F8BFF]/50 hover:text-white"
          >
            لا يوجد سيرفر مربوط بعد — اضغط للإعداد
          </button>
        )}
      </div>

      {/* Divided Navigation Sections */}
      <nav className="flex-1 space-y-6 overflow-y-auto px-3 py-5">
        {NAV_GROUPS.map((group) => (
          <div key={group.title} className="space-y-1.5">
            <div className="px-3 text-[11px] font-medium text-[#64748B]">
              {group.title}
            </div>
            <div className="space-y-1">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectSection(item.id)}
                    className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#131C2E] text-[#F8FAFC] border border-white/[0.08]'
                        : 'text-[#94A3B8] hover:bg-white/[0.03] hover:text-[#E2E8F0] border border-transparent'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        active ? 'text-[#4F8BFF]' : 'text-[#64748B]'
                      }`}
                    />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Real Runtime Bot Connection Footer */}
      <div className="border-t border-white/[0.08] px-4 py-4">
        <div className="flex items-center gap-3">
          {state.bot.botAvatarUrl ? (
            <img
              src={state.bot.botAvatarUrl}
              alt={state.bot.botUsername || 'Bot'}
              className="h-9 w-9 rounded-full border border-white/15 object-cover shrink-0"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/10 bg-[#06080D] text-[#64748B]">
              <Bot className="h-4 w-4" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-semibold text-[#E2E8F0]">
              {state.bot.connected
                ? state.bot.botUsername
                : state.bot.configured
                  ? 'جاري الاتصال بالبوت...'
                  : 'البوت غير متصل'}
            </div>
            <div className="mt-0.5 text-[11px] text-[#64748B] tabular-nums">
              {state.bot.connected
                ? `متصل · ${state.bot.guildCount} سيرفر`
                : state.credentials.hasBotToken
                  ? 'التوكن محفوظ'
                  : 'بانتظار حفظ التوكن'}
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
