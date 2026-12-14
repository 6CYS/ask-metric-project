<template>
  <div class="row-actions grid grid-flow-col items-center justify-center gap-1">
    <slot />
  </div>
</template>

<style scoped>
/* 旧版浏览器不支持 :focus-visible 时也要能定位键盘焦点。 */
.row-actions :deep(button:focus) {
  outline: 2px solid currentColor;
  outline-offset: 1px;
  box-shadow: none;
}
.row-actions :deep(button:focus:not(:focus-visible)) {
  outline: none;
}
</style>
