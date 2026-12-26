'use client';
import { usePathname } from 'next/navigation';
import { ThemeToggle } from './ThemeToggle';
export function LegacyFrame({children}:{children:React.ReactNode}){const pathname=usePathname();return pathname==='/'?<>{children}</>:<><ThemeToggle/><div className="site">{children}</div></>;}
