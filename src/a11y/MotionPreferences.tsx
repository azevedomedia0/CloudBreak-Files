import React from 'react';
import { MotionConfig } from 'motion/react';
import { useReducedMotion } from './useReducedMotion';

/** Makes every `motion` animation (including lucide-animated icons) follow the reduced-motion setting. */
export const MotionPreferences: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const reduced = useReducedMotion();
  return <MotionConfig reducedMotion={reduced ? 'always' : 'never'}>{children}</MotionConfig>;
};
