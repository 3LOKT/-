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
    <aside className="flex w-full flex-col border-b border-white/[0.08] bg-[#090d16] lg:sticky lg:top-0 lg:h-screen lg:w-[280px] lg:shrink-0 lg:border-b-0 lg:border-l">
      <div className="flex items-center justify-between border-b border-white/[0.08] px-6 py-6">
        <button
          type="button"
          onClick={() => onSelectSection('overview')}
          className="font-display text-lg font-extrabold tracking-[0.05em] text-white whitespace-nowrap"
        >
          QQ · XX · DD
        </button>
        <span className="font-mono-tabular rounded-[4px] border border-[#2e6ff2]/30 bg-[#2e6ff2]/[0.12] px-2 py-0.5 text-[10px] font-bold tracking-[0.12em] text-[#2e6ff2]">
          VIP ROLES
        </span>
      </div>

      <div className="border-b border-white/[0.08] px-5 py-4">
        <label className="mb-2 block text-[11px] font-medium tracking-[0.04em] text-[#eaf0fa]/45">
          السيرفر النشط
        </label>
        {state.guilds.length > 0 ? (
          <select
            value={state.activeGuildId || ''}
            onChange={(e) => onSelectGuild(e.target.value)}
            className="w-full rounded-[8px] border border-white/[0.14] bg-black/25 px-3 py-2.5 text-xs font-medium text-[#eaf0fa] outline-none focus:border-[#2e6ff2]"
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
            className="w-full rounded-[8px] border border-dashed border-white/[0.16] bg-black/25 px-3 py-2.5 text-right text-[11px] text-[#eaf0fa]/60 transition-colors hover:border-[#2e6ff2]/50 hover:text-white"
          >
            لا يوجد سيرفر مربوط بعد — اضغط للإعداد
          </button>
        )}
      </div>

      <nav className="flex-1 space-y-[18px] overflow-y-auto px-3.5 py-[18px]">
        {NAV_GROUPS.map((group) => (
          <div key={group.title} className="space-y-1">
            <div className="px-2.5 pb-1.5 text-[10px] font-bold tracking-[0.08em] text-[#eaf0fa]/35">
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
                    className={`flex w-full items-center gap-2.5 rounded-[8px] border px-3 py-2.5 text-right text-[13px] font-medium transition-colors whitespace-nowrap ${
                      active
                        ? 'border-[#2e6ff2]/35 bg-[#2e6ff2]/[0.14] text-white'
                        : 'border-transparent bg-transparent text-[#eaf0fa]/65 hover:bg-white/[0.04] hover:text-white'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        active ? 'text-[#60a5fa]' : 'text-[#eaf0fa]/55'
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

      <div className="border-t border-white/[0.08] bg-black/20 px-5 py-4">
        <div className="flex items-center gap-3">
          {state.bot.botAvatarUrl ? (
            <img
              src={state.bot.botAvatarUrl}
              alt={state.bot.botUsername || 'Bot'}
              className="h-9 w-9 shrink-0 rounded-full border border-white/[0.12] object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.03] text-[#eaf0fa]/45">
              <Bot className="h-4 w-4" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold text-white">
              {state.bot.connected
                ? state.bot.botUsername
                : state.bot.configured
                  ? 'جاري الاتصال بالبوت...'
                  : 'البوت غير متصل'}
            </div>
            <div className="mt-0.5 font-mono-tabular text-[10px] text-[#eaf0fa]/45">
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
