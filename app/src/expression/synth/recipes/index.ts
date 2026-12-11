import type { Recipe } from '../score';
import { boot } from './boot';
import { chirpHappy } from './chirpHappy';
import { confused } from './confused';
import { curious } from './curious';
import { ouch } from './ouch';
import { relief } from './relief';
import { sleepy } from './sleepy';

export const RECIPES = { chirpHappy, ouch, curious, confused, relief, boot, sleepy } as const satisfies Record<string, Recipe>;
export type RecipeName = keyof typeof RECIPES;
export const RECIPE_NAMES = Object.keys(RECIPES) as RecipeName[];
