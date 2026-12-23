import { sampleDay } from '@tomic/table-page/TablePage/tableTemplates';
import type { TemplateDefinition } from '../model';
import weekMenu from './apps/weekmenu.js?raw';

/** Chores, plants, recipes and a week menu that fills the shopping list. */
export const householdStarter = (): TemplateDefinition => {
  const dishes = {
    pasta: 'Pasta with tomato sauce',
    curry: 'Vegetable curry',
    omelette: 'Mushroom omelette',
    soup: 'Lentil soup',
    pancakes: 'Pancakes',
  };

  return {
    id: 'household',
    title: 'Household',
    description: 'Chores, a week menu, groceries and plants.',
    icon: '🏡',
    parts: [
      {
        key: 'start',
        kind: 'document',
        name: 'Start here',
        text: [
          'Run your home together. The examples show how it works; change or delete them as you like.',
          '# Try this',
          '- [ ] Choose what you eat this week in {{week-menu}}',
          '- [ ] Put the ingredients on {{groceries}} with one button',
          '- [ ] Decide who does what in {{chores}}',
          '- [ ] Press Watered in {{plants}} after you water one',
          '# Good to know',
          '- Your own dishes go in {{recipes}}. Write one ingredient per line, such as “400 g rice”.',
          '- Share this drive with the people you live with, so everyone sees the same lists.',
        ].join('\n'),
      },
      {
        key: 'chores',
        kind: 'table',
        catalogId: 'household-chores',
        name: 'Chores',
      },
      {
        key: 'week-menu',
        kind: 'app',
        name: 'Week menu',
        description:
          'Plan a recipe per day and put the ingredients on the list.',
        emoji: '🍽️',
        source: weekMenu,
        tables: ['meals', 'recipes', 'groceries'],
      },
      {
        key: 'groceries',
        kind: 'table',
        name: 'Groceries',
        rowName: 'Item',
        // The grocery list template, with a unit for what recipes need.
        spec: {
          columns: [
            { key: 'quantity', name: 'Quantity', type: 'number' },
            {
              key: 'unit',
              name: 'Unit',
              type: 'text',
              description: 'Such as g or ml. Empty for pieces.',
            },
            { key: 'bought', name: 'Bought', type: 'checkbox' },
          ],
          views: [
            {
              key: 'list',
              name: 'List',
              kind: 'table',
              default: true,
              columns: ['name', 'quantity', 'unit'],
              columnOrder: ['got-it', 'name', 'quantity', 'unit'],
              rowActions: [
                {
                  id: 'got-it',
                  label: 'Got it',
                  kind: 'toggle',
                  column: 'bought',
                },
              ],
              quickAdd: {
                label: 'Add item',
                field: 'name',
                placeholder: 'What do you need?',
              },
            },
          ],
        },
        rows: [
          { name: 'Bread', quantity: 1, bought: false },
          { name: 'Coffee', quantity: 2, bought: false },
          { name: 'Onions', quantity: 1, bought: false },
          { name: 'Dish soap', quantity: 1, bought: true },
        ],
      },
      {
        key: 'recipes',
        kind: 'table',
        name: 'Recipes',
        rowName: 'Recipe',
        spec: {
          columns: [
            // @wc-context: recipe
            { key: 'servings', name: 'Servings', type: 'number' },
            {
              key: 'cooking-time',
              name: 'Cooking time',
              type: 'number',
              description: 'In minutes',
            },
            {
              key: 'ingredients',
              name: 'Ingredients',
              type: 'markdown',
              description: 'One per line, such as “400 g rice”',
            },
            { key: 'method', name: 'Method', type: 'markdown' },
          ],
          views: [
            {
              key: 'all',
              name: 'All recipes',
              kind: 'table',
              sortByColumn: 'name',
              sortDesc: false,
              default: true,
            },
          ],
        },
        rows: [
          {
            _id: 'pasta',
            name: dishes.pasta,
            servings: 4,
            'cooking-time': 25,
            ingredients: ingredients(
              ['400 g', 'Spaghetti'],
              ['800 g', 'Tomatoes'],
              ['2', 'Onions'],
              ['100 g', 'Parmesan'],
            ),
            method:
              'Fry the onions, add the tomatoes and let the sauce simmer while the pasta cooks.',
          },
          {
            _id: 'curry',
            name: dishes.curry,
            servings: 4,
            'cooking-time': 35,
            ingredients: ingredients(
              ['300 g', 'Rice'],
              ['1', 'Cauliflower'],
              ['400 ml', 'Coconut milk'],
              ['2', 'Onions'],
              ['50 g', 'Curry paste'],
            ),
            method:
              'Fry the onions with the curry paste, add the rest and simmer for 20 minutes. Serve with rice.',
          },
          {
            _id: 'omelette',
            name: dishes.omelette,
            servings: 2,
            'cooking-time': 15,
            ingredients: ingredients(
              ['6', 'Eggs'],
              ['250 g', 'Mushrooms'],
              ['1', 'Bread'],
            ),
            method:
              'Fry the mushrooms until brown, pour the beaten eggs over them and cook gently.',
          },
          {
            _id: 'soup',
            name: dishes.soup,
            servings: 4,
            'cooking-time': 40,
            ingredients: ingredients(
              ['300 g', 'Red lentils'],
              ['4', 'Carrots'],
              ['2', 'Onions'],
              ['400 g', 'Tomatoes'],
            ),
            method:
              'Cut everything up, cover it with stock and cook until the lentils are soft.',
          },
          {
            _id: 'pancakes',
            name: dishes.pancakes,
            servings: 4,
            'cooking-time': 30,
            ingredients: ingredients(
              ['250 g', 'Flour'],
              ['500 ml', 'Milk'],
              ['2', 'Eggs'],
            ),
            method:
              'Whisk everything into a smooth batter and bake thin pancakes in a hot pan.',
          },
        ],
      },
      {
        key: 'meals',
        kind: 'table',
        name: 'Meals',
        rowName: 'Meal',
        spec: {
          columns: [
            { key: 'date', name: 'Date', type: 'date' },
            {
              key: 'recipe',
              name: 'Recipe',
              type: 'relation',
              relatesTo: 'recipes',
            },
          ],
          views: [
            {
              key: 'all',
              name: 'All meals',
              kind: 'table',
              sortByColumn: 'date',
              sortDesc: true,
              default: true,
            },
            {
              key: 'calendar',
              name: 'Calendar',
              kind: 'calendar',
              groupByColumn: 'date',
            },
          ],
        },
        rows: [
          { name: dishes.pancakes, date: sampleDay(-1), recipe: 'pancakes' },
          { name: dishes.pasta, date: sampleDay(0), recipe: 'pasta' },
          { name: dishes.curry, date: sampleDay(1), recipe: 'curry' },
          { name: dishes.soup, date: sampleDay(3), recipe: 'soup' },
        ],
      },
      {
        key: 'plants',
        kind: 'table',
        catalogId: 'plant-care',
        name: 'Plants',
      },
    ],
  };
};

/** One ingredient per line, as a list. */
const ingredients = (...lines: Array<[amount: string, name: string]>) =>
  lines
    .map(([amount, name]) => /* @wc-ignore */ `- ${amount} ${name}`)
    .join('\n');
