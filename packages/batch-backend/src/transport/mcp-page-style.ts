// Calm Studio tokens are inline here because these documents disallow external styles.
export const mcpPageStyle = `<style>
  body{margin:clamp(1rem,6vh,4rem) auto;padding:0 1rem;max-width:36rem;
    font:1rem/1.5 system-ui;color:#1d2935;background:#fafbfc;overflow-wrap:anywhere}
  h1{font-size:1.5rem;line-height:1.25}
  a{color:#214f80;text-underline-offset:.18em}
  select,button{font:inherit;min-height:44px;max-width:100%;padding:.5rem .875rem;
    border:1px solid #596777;border-radius:4px;background:white;color:inherit;cursor:pointer}
  select{display:block;width:100%;margin-top:.375rem}
  button{background:#214f80;border-color:transparent;color:white;font-weight:600}
  button:hover{background:#183f69}
  :focus-visible{outline:3px solid #214f80;outline-offset:3px}
  label{font-weight:600}
  p label{display:flex;gap:.75rem;align-items:flex-start;cursor:pointer;font-weight:400;
    border-top:1px solid #d6dde4;padding-top:1rem}
  input[type=checkbox]{flex:none;width:1.25rem;height:1.25rem;margin:.125rem 0;accent-color:#214f80}
  dl{display:grid;grid-template-columns:38% 1fr;border-bottom:1px solid #d6dde4}
  dt,dd{margin:0;padding:.625rem 0;border-top:1px solid #d6dde4}
  dt{font-size:.875rem;color:#596777;padding-right:.75rem}
  dd{font-weight:600}
  @media(max-width:30rem){button{width:100%}body{margin:1.5rem auto}}
</style>`;
