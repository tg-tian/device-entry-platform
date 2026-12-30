package demo.lowcode.integration;

import com.inspur.edp.ai.flow.ubml.dt.service.GlobalParamService;
import com.inspur.edp.ai.flow.ubml.rt.event.WebSocketEvent;
import io.iec.edp.caf.boot.context.CAFContext;
import io.iec.edp.caf.core.session.CafSession;
import io.iec.edp.caf.core.session.ICafSessionService;
import io.iec.edp.caf.core.session.SessionType;
import java.util.HashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import org.aopalliance.intercept.MethodInterceptor;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.context.ApplicationListener;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.PropertySource;
import org.springframework.context.event.ContextRefreshedEvent;
import org.springframework.core.env.Environment;

@Configuration(proxyBeanMethods = false)
@PropertySource("classpath:device-event-startup.properties")
public class DeviceEventStartup implements ApplicationListener<ContextRefreshedEvent> {
    private final AtomicBoolean started = new AtomicBoolean();

    // iGIX 使用同一组全局参数构造设备列表、事件和指令地址。每次调用都读取本次 CAF 会话。
    @Bean
    public static BeanPostProcessor tenantDeviceParameters(Environment config) {
        // 部分租户的 iGIX 库没有 globalparam 表。只接管本设备服务的三个地址。
        String listUrl = config.getRequiredProperty("inbuilder.device-list.url");
        String commandUrl = config.getRequiredProperty("inbuilder.device-command.url");
        String eventUrl = config.getRequiredProperty("inbuilder.device-event.url");
        return new BeanPostProcessor() {
            @Override
            public Object postProcessAfterInitialization(Object bean, String name) {
                if (!(bean instanceof GlobalParamService)) return bean;
                ProxyFactory proxy = new ProxyFactory(bean);
                proxy.setProxyTargetClass(true);
                proxy.addAdvice((MethodInterceptor) call -> {
                    if (!"getParamValue".equals(call.getMethod().getName())) return call.proceed();
                    String key = (String) call.getArguments()[0];
                    String url;
                    if ("DEVICE_LIST_URL".equals(key)) url = listUrl;
                    else if ("DEVICE_CMD_EXECUTE_URL".equals(key)) url = commandUrl;
                    else if ("DEVICE_EVENT_LISTEN_URL".equals(key)) url = eventUrl;
                    else return call.proceed();
                    CafSession session = CAFContext.current.getCurrentSession();
                    return deviceUrl(url, session == null ? null : session.getTenantId());
                });
                return proxy.getProxy(bean.getClass().getClassLoader());
            }
        };
    }

    static String deviceUrl(String url, Integer tenant) {
        if (url == null || url.trim().isEmpty()) return url;
        if (tenant == null || tenant <= 0) throw new IllegalStateException("Missing device tenant");
        // 列表调用方在地址末尾追加型号值，必须保留末尾的 modelId=。
        int pos = url.indexOf('?');
        String base = pos < 0 ? url : url.substring(0, pos);
        StringBuilder result = new StringBuilder(base).append("?tenantId=").append(tenant);
        if (pos >= 0) {
            for (String param : url.substring(pos + 1).split("&")) {
                if (!param.isEmpty() && !param.startsWith("tenantId=")) result.append('&').append(param);
            }
        }
        return result.toString();
    }

    @Override
    public void onApplicationEvent(ContextRefreshedEvent event) {
        if (!started.compareAndSet(false, true)) return;
        Environment config = event.getApplicationContext().getEnvironment();
        String url = config.getRequiredProperty("inbuilder.device-event.url");
        String user = config.getRequiredProperty("inbuilder.device-event.user");
        Integer tenant = config.getRequiredProperty("inbuilder.device-event.tenant", Integer.class);
        // Keep the worker's context separate from the server's startup thread.
        Thread startup = new Thread(() -> {
            try {
                ICafSessionService sessions = event.getApplicationContext().getBean(ICafSessionService.class);
                CafSession session = sessions.create(tenant, user, "zh-CHS", new HashMap<>(), SessionType.backend);
                CAFContext.current.getService().setCurrentThreadPoolSession(session);
                // Both the native websocket and its reconnect worker inherit this session.
                WebSocketEvent.start(deviceUrl(url, session.getTenantId()));
                System.out.println("[DeviceEventStartup] Started device listener with backend session");
            } catch (Exception ex) {
                System.err.println("[DeviceEventStartup] Listener startup failed: " + ex);
                ex.printStackTrace();
            } finally {
                CAFContext.current.getService().clearCurrentThreadPoolSession();
            }
        }, "device-listener-startup");
        startup.start();
    }
}
