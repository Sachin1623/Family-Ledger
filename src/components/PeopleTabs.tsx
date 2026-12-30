import { useNavigate } from 'react-router-dom';
import { clsx } from 'clsx';
import { useAuth } from '../context/AuthContext';
import { useFriendRequestCount } from '../lib/useFriendRequestCount';

// "Chats | Friends": the two halves of the people side of the app, reached from the chat icon in the header. A red count on Friends says how
// many friend requests are waiting for an answer.
export default function PeopleTabs({ active, aurora = false }: { active: 'chats' | 'friends'; aurora?: boolean }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const waiting = useFriendRequestCount(user?.uid);
  if (!user) return null;
  return (
    <div className={clsx('flex rounded-2xl p-1 gap-1', aurora ? 'bg-white/10' : 'bg-[#eaf0f3]')} role="tablist">
      {([
        ['chats', 'Chats', '/chat', 0],
        ['friends', 'Friends', '/friends', waiting],
      ] as const).map(([id, label, to, count]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={active === id}
          onClick={() => active !== id && navigate(to, { replace: true })}
          className={clsx('flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-extrabold transition-all', active === id ? (aurora ? 'text-[#062a2a] shadow-md' : 'bg-white text-primary shadow-sm') : (aurora ? 'text-[#98A2C3]' : 'text-text-muted'))}
          style={aurora && active === id ? { backgroundImage: 'linear-gradient(90deg,#5EEAD4,#38bdf8)' } : undefined}
        >
          {label}
          {count > 0 && <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-error text-white text-[10px] font-black flex items-center justify-center">{count}</span>}
        </button>
      ))}
    </div>
  );
}
