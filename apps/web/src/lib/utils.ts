import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** True on touch screens (phones, tablets), where there is no hover or precise pointer. */
export const coarsePointer = () => window.matchMedia('(pointer: coarse)').matches;
