// @wc-ignore-file
/**
 * What an app gets for `store.ui.form` while it is checked. The host's own form
 * is in the page around the frame, where nothing can fill it in. So this draws
 * a plain one in the frame, with the same labels, for the steps of `try_app`.
 * It saves to the store of the check (`checkAnswers.js`).
 *
 * `fillsIn`: fills in an example for each field and saves, without drawing.
 * The automatic check does that, so that the app meets a row it added.
 */
export function checkForm({ send, fillsIn }) {
  const save = (args, values) =>
    send('form', { ...args, check: 'save', values });

  return async args => {
    const { title, fields, buttons } = await send('form', {
      ...args,
      check: 'fields',
    });

    if (fillsIn) {
      const values = fields.map(({ property, value, example }) => [
        property,
        value ?? example,
      ]);

      return save(args, Object.fromEntries(values)).catch(() => null);
    }

    return new Promise(resolve => {
      const box = document.createElement('div');
      box.className = 'atomic-ui';
      box.dataset.checkForm = '';
      box.style.cssText =
        'position:fixed;inset:0;z-index:2147483647;overflow:auto;padding:16px;background:var(--t-color-bg-body, #fff)';
      const heading = document.createElement('h2');
      heading.textContent = title;
      const form = document.createElement('form');
      const inputs = fields.map(drawField);

      const close = result => {
        box.remove();
        resolve(result);
      };

      const cancel = buttonOf('Cancel', 'button', buttons?.cancel);
      cancel.onclick = () => close(null);
      const refusal = document.createElement('p');
      refusal.setAttribute('role', 'alert');
      form.append(
        ...inputs.map(({ label }) => label),
        refusal,
        cancel,
        buttonOf('Save', 'submit', buttons?.save),
      );

      form.onsubmit = event => {
        event.preventDefault();
        event.stopPropagation();
        const values = inputs.map(({ property, read }) => [property, read()]);
        // As the host's form: it stays open and says why.
        save(args, Object.fromEntries(values)).then(close, error => {
          refusal.textContent = error.message;
        });
      };

      box.append(heading, form);
      document.body.append(box);
    });
  };
}

/** `shown`: the same in the language of the person. A step may use both. */
function buttonOf(text, type, shown = text) {
  const button = document.createElement('button');
  button.textContent = shown;
  button.dataset.label = text;
  button.type = type;

  return button;
}

const INPUT_TYPES = {
  integer: 'number',
  float: 'number',
  date: 'date',
  timestamp: 'datetime-local',
  boolean: 'checkbox',
};

/** One field: its `<label>`, and what is in it as the column takes it. */
function drawField(field) {
  const { property, label: text, type, required, options, many, value } = field;
  const label = document.createElement('label');
  const input = document.createElement(
    options ? 'select' : type === 'markdown' ? 'textarea' : 'input',
  );
  // A step can also name the column itself.
  input.name = field.name;
  label.append(`${text} `, input);
  if (required && type !== 'boolean') input.required = true;

  if (options) {
    input.multiple = many;
    if (!many) input.add(new Option('', ''));
    const chosen = [value ?? []].flat();
    for (const each of options)
      input.add(
        new Option(each.label, each.value, false, chosen.includes(each.value)),
      );
  } else if (input.tagName === 'INPUT') {
    input.type = INPUT_TYPES[type] ?? 'text';
    if (type === 'float') input.step = 'any';
  }

  if (type === 'boolean') input.checked = value === true;
  else if (!options && value !== undefined)
    input.value =
      type === 'timestamp'
        ? new Date(value - new Date(value).getTimezoneOffset() * 60_000)
            .toISOString()
            .slice(0, 16)
        : value;

  const read = () => {
    if (options) {
      const chosen = [...input.selectedOptions]
        .map(option => option.value)
        .filter(Boolean);

      return type === 'resourceArray'
        ? chosen.length > 0
          ? chosen
          : undefined
        : chosen[0];
    }

    // Unticked and never touched is no value, as in the host's form.
    if (type === 'boolean')
      return input.checked || (value !== undefined ? false : undefined);
    if (input.value === '') return undefined;
    if (type === 'integer' || type === 'float') return Number(input.value);
    if (type === 'timestamp') return new Date(input.value).getTime();

    return input.value;
  };

  return { property, label, read };
}
