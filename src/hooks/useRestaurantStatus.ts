import { useEffect, useMemo, useState } from 'react';
import {
  getRestaurantOperatingStatus,
  type OperatingStatusRestaurantInput,
} from '../services/restaurantStatusService';
import type { OperatingStatusResult } from '../types/models';

const STATUS_TICK_MS = 30_000;

export type RestaurantStatusPhase = 'LOADING' | 'OPEN' | 'PAUSED' | 'CLOSED';

export interface LiveRestaurantStatusResult extends OperatingStatusResult {
  isLoading: boolean;
  statusPhase: RestaurantStatusPhase;
}

const LOADING_OPERATING_STATUS: LiveRestaurantStatusResult = {
  restaurantStatus: 'OPEN',
  orderingStatus: 'OPEN',
  canOrder: true,
  reason: null,
  isManualOverride: false,
  manualStatusOverride: 'AUTOMATIC',
  pauseReason: null,
  activeWindowLabel: null,
  nextChangeLabel: null,
  isLoading: true,
  statusPhase: 'LOADING',
};

/**
 * Evaluates live timezone-aware operating status (LOADING / OPEN / PAUSED / CLOSED)
 * and ticks every 30 seconds so open/close transitions update automatically without reload.
 * Never treats a null/loading restaurant as CLOSED.
 */
export function useRestaurantStatus(
  restaurant: OperatingStatusRestaurantInput | null | undefined
): LiveRestaurantStatusResult {
  const [tick, setTick] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => {
      setTick(Date.now());
    }, STATUS_TICK_MS);
    return () => window.clearInterval(id);
  }, []);

  return useMemo(() => {
    if (!restaurant) {
      return LOADING_OPERATING_STATUS;
    }
    const evaluated = getRestaurantOperatingStatus(restaurant, new Date(tick));
    const statusPhase: RestaurantStatusPhase =
      evaluated.orderingStatus === 'PAUSED'
        ? 'PAUSED'
        : !evaluated.canOrder || evaluated.restaurantStatus === 'CLOSED'
          ? 'CLOSED'
          : 'OPEN';
    return {
      ...evaluated,
      isLoading: false,
      statusPhase,
    };
  }, [restaurant, tick]);
}
