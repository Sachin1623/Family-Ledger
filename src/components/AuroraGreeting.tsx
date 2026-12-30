import React from 'react';
import { useAuth } from '../context/AuthContext';
import { useLook } from '../lib/look';
import { useHomeStats } from '../lib/homeStats';

// The big greeting at the top of Home in the Aurora look: the time of day, the first name, and how many things are waiting today.
export default function AuroraGreeting() {
  const look = useLook();
  const { user, profile } = useAuth();
  const today = useHomeStats().today;
  const waiting = !today || today.loading ? -1 : today.waiting;
  if (look !== 'aurora') return null;
  const first = String(profile?.displayName || user?.displayName || '').trim().split(/\s+/)[0];
  const h = new Date().getHours();
  const part = h < 5 ? 'Late night' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  return (
    <div className="pt-1 pb-1">
      <p className="text-[13px] font-semibold fl-au-mut">{part}</p>
      <h1 className="text-[26px] leading-[1.1] font-black tracking-tight fl-au-text mt-0.5" style={{ fontFamily: "'Sora', 'Work Sans', system-ui, sans-serif" }}>
        {first ? `${first}, ` : ''}
        {waiting > 0
          ? <>{waiting === 1 ? '1 thing is' : `${waiting} things are`} <span className="fl-au-grad">waiting for you</span></>
          : waiting === 0
            ? <>you're <span className="fl-au-grad">all caught up</span></>
            : <span className="fl-au-grad">welcome back</span>}
      </h1>
    </div>
  );
}
