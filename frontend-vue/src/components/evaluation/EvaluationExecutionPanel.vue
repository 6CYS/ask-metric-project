<script setup lang="ts">
defineOptions({ inheritAttrs: false })
</script>

<template>
  <section class="evaluation-panel mx-auto max-w-4xl" aria-label="执行测评">
    <header class="evaluation-panel-header border-b">
      <div>
        <h2>发起测评</h2>
        <p>每组使用独立会话，按顺序提问。每轮问数完成后自动进行 AI 评分。</p>
      </div>
    </header>
    <div class="p-5"><slot /></div>
    <footer class="flex justify-end gap-2 border-t px-5 py-4"><slot name="footer" /></footer>
  </section>
</template>
