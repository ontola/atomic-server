// @wc-ignore-file
import { expect, it } from 'vitest';
import { declaredTwice } from './declaredTwice';

it('finds a function that is declared twice in one block', () => {
  expect(
    declaredTwice(`export async function view({ root }) {
  function draw() {
    function row() {}

    row();
  }

  async function save() {
    function row() {}
  }

  const go = () => draw();

  function draw() {}
}`),
  ).toEqual(['draw']);
});

it('leaves alone what has the same name in another block', () => {
  expect(
    declaredTwice(`function one() {
  function draw() {}
}
function two() {
  function draw() {}
}`),
  ).toEqual([]);
});
