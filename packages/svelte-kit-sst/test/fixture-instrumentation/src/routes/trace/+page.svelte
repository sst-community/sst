<script lang="ts">
	let { data } = $props();
</script>

<p id="order">{data.order.join(',')}</p>
<p id="env">{data.env}</p>
